import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, realpath, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  ClaudeConnection,
  createClaudeCordisPlugin,
  CLAUDE_RUN_CAPABILITY,
  desktopClaudeConfig,
  openExternalAgentStore,
  type ClaudeConnectionConfig,
  type ClaudeProcessRunner
} from '@keeco/plugins/external-agents';
import { runClaudeProcess } from '../packages/plugins/src/modules/external-agents/claude-process.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('passes only explicitly configured provider credentials without exposing them in results', async () => {
  const w = await world();
  const apiCredentials = { apiKey: 'owned-claude-key', baseUrl: 'https://messages.example' };
  const connection = new ClaudeConnection({ ...w.config, apiCredentials }, w.all, w.runner);
  cleanup.push(() => connection.close());
  const result = await connection.run(w.input);
  expect(result).toMatchObject({ state: 'completed' });
  expect(w.launches.at(-1)?.env).toMatchObject({
    ANTHROPIC_API_KEY: apiCredentials.apiKey,
    ANTHROPIC_BASE_URL: apiCredentials.baseUrl
  });
  expect(JSON.stringify(result)).not.toContain(apiCredentials.apiKey);
  expect(w.launches.at(-1)?.args).toContain('--restricted');
});

async function world(scenario = '', writable = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-claude-test-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const all = await openExternalAgentStore(db);
  const store = all.forProvider('claude-code');
  const launches: Parameters<ClaudeProcessRunner>[0][] = [];
  const runner: ClaudeProcessRunner = async (input) => {
    launches.push(input);
    return runClaudeProcess({
      ...input,
      command: process.execPath,
      args: [
        fileURLToPath(new URL('./fixtures/claude-host/server.mjs', import.meta.url)),
        ...input.args
      ],
      env: { ...input.env, KEECO_TEST_SCENARIO: scenario }
    });
  };
  const executable = join(root, 'claude-stub');
  await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
  const config: ClaudeConnectionConfig = {
    executable,
    home: join(root, 'profile'),
    workspaceRoot: join(root, 'work'),
    writable,
    timeoutMs: 10_000
  };
  const connection = new ClaudeConnection(config, all, runner, {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ANTHROPIC_API_KEY: 'must-not-inherit',
    NODE_OPTIONS: '--inspect',
    CLAUDE_CODE_USE_BEDROCK: '1'
  });
  cleanup.push(() => connection.close());
  const controller = new AbortController();
  const input = {
    ownerId: owner.ownerId,
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'call-1',
    prompt: 'Explicit task context',
    signal: controller.signal,
    authorize: vi.fn(async () => {})
  };
  return { root, db, all, store, config, connection, input, runner, launches, controller };
}

it('discovers only configured locations and supports explicit disabling without starting a process', async () => {
  const w = await world();
  await symlink(process.execPath, join(w.root, 'claude'));
  expect(await desktopClaudeConfig(undefined, w.root, w.root)).toMatchObject({
    executable: await realpath(process.execPath),
    writable: false
  });
  expect(await desktopClaudeConfig(null, w.root, w.root)).toBeNull();
  expect(await w.connection.status()).toMatchObject({
    installed: true,
    authenticated: 'not_checked'
  });
  expect(w.launches).toHaveLength(0);
});

it('executes structured print mode, strips ambient credentials and deduplicates completed calls', async () => {
  const w = await world();
  expect(await w.connection.run(w.input)).toMatchObject({
    provider: 'claude-code',
    state: 'completed',
    output: 'result: Explicit task context',
    memoryWrite: 'not-inferred-from-agent-output',
    duplicate: false
  });
  const task = w.launches[2]!;
  expect(task.input).toBe(w.input.prompt);
  expect(task.args).not.toContain(w.input.prompt);
  expect(task.env).toEqual({
    PATH: process.env.PATH,
    HOME: w.config.home,
    CLAUDE_CONFIG_DIR: w.config.home
  });
  expect(task.args[task.args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,TodoWrite');
  expect((await w.store.find(w.input.runId, w.input.callId))?.threadId).toBe(
    '11111111-1111-4111-8111-111111111111'
  );
  expect((await w.connection.run(w.input)).duplicate).toBe(true);
  expect(w.launches).toHaveLength(3);
  await expect(w.connection.run({ ...w.input, prompt: 'changed' })).rejects.toThrow(
    'call_conflict'
  );
});

it('resumes only the owned session and adds file editing only under host configuration', async () => {
  const w = await world('', true);
  await w.connection.run(w.input);
  await w.connection.run({ ...w.input, runId: newEntityId(), callId: 'call-2' });
  expect(w.launches[5]!.args).toContain('--resume');
  expect(w.launches[5]!.args).toContain('Read,Glob,Grep,TodoWrite,Write,Edit');
  await w.connection.run({ ...w.input, ownerId: newEntityId(), runId: newEntityId() });
  expect(w.launches[8]!.args).not.toContain('--resume');
});

it.each([
  ['old-version', 'version_unsupported', 1],
  ['logged-out', 'login_required', 2],
  ['wrong-profile', 'profile_mismatch', 2]
])('rejects %s before sending task materials', async (scenario, reason, count) => {
  const w = await world(String(scenario));
  await expect(w.connection.run(w.input)).rejects.toThrow(String(reason));
  expect(w.launches).toHaveLength(Number(count));
  expect(w.launches.every((launch) => !launch.input)).toBe(true);
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('failed');
});

it.each([
  'bad-policy',
  'bad-tools',
  'extra-directory',
  'wrong-session',
  'malformed',
  'huge-output',
  'crash'
])('retains unknown outcomes for %s and never automatically retries', async (scenario) => {
  const w = await world(scenario);
  await expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
  const count = w.launches.length;
  await expect(w.connection.run({ ...w.input, callId: 'next' })).rejects.toMatchObject({
    code: 'EXTERNAL_UNKNOWN'
  });
  expect(await w.connection.reconcile(w.input)).toMatchObject({
    checked: 0,
    unresolved: 1,
    retried: false,
    reason: 'runtime-status-query-unavailable'
  });
  expect(w.launches).toHaveLength(count);
});

it('treats subtype success with is_error true as failure, matching real authentication errors', async () => {
  const w = await world('failure');
  expect(await w.connection.run(w.input)).toMatchObject({ state: 'failed' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('failed');
});

it.each(['cancel', 'revoke', 'dispose'])(
  'stops owned execution on %s without claiming completed side effects',
  async (mode) => {
    const w = await world('hang');
    const stopAfterDispatch = async () => {
      await vi.waitFor(
        async () =>
          expect((await w.store.find(w.input.runId, w.input.callId))?.threadId).toBeTruthy(),
        { timeout: w.config.timeoutMs }
      );
      if (mode === 'cancel') w.controller.abort();
      if (mode === 'revoke') w.input.authorize.mockRejectedValue(new Error('revoked'));
      if (mode === 'dispose') await w.connection.close();
    };
    await Promise.all([
      expect(w.connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' }),
      stopAfterDispatch()
    ]);
    expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
  }
);

it('keeps Codex uncertainty and thread mappings separate without rerunning startup recovery', async () => {
  const w = await world();
  const id = newEntityId();
  await w.all.insert({
    id,
    ...w.input,
    digest: 'codex',
    binding: 'binding',
    state: 'dispatched',
    threadId: 'codex-thread',
    turnId: 'codex-turn',
    output: null
  });
  const scoped = w.all.forProvider('claude-code');
  expect(await scoped.uncertain(w.input.ownerId, w.input.sessionId)).toEqual([]);
  await w.all.bindThread(w.input.ownerId, w.input.sessionId, 'binding', 'codex-thread');
  expect(await scoped.thread(w.input.ownerId, w.input.sessionId, 'binding')).toBeNull();
  await scoped.update(id, { state: 'completed' });
  expect((await w.all.find(w.input.runId, w.input.callId))?.state).toBe('dispatched');
  expect(await w.connection.run({ ...w.input, callId: 'claude-call' })).toMatchObject({
    state: 'completed'
  });
  const reopened = await openExternalAgentStore(w.db);
  expect((await reopened.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
  expect(
    (await reopened.forProvider('claude-code').find(w.input.runId, 'claude-call'))?.state
  ).toBe('completed');
});

it('refuses a workspace symlink before starting the runtime', async () => {
  const w = await world();
  await mkdir(join(w.config.workspaceRoot, w.input.ownerId), { recursive: true });
  await symlink(w.root, join(w.config.workspaceRoot, w.input.ownerId, w.input.sessionId));
  await expect(w.connection.run(w.input)).rejects.toThrow('symlink_refused');
  expect(w.launches).toHaveLength(0);
});

it('upgrades the previous Codex schema without changing IDs or thread ownership', async () => {
  const w = await world();
  const id = newEntityId();
  await w.all.insert({
    id,
    ...w.input,
    digest: 'previous',
    binding: 'previous-binding',
    state: 'completed',
    threadId: 'previous-thread',
    turnId: 'previous-turn',
    output: 'previous-result'
  });
  await w.all.bindThread(w.input.ownerId, w.input.sessionId, 'previous-binding', 'previous-thread');
  // Restore the actual pre-provider schema in this isolated fixture only.
  await w.db.query('DROP TABLE external_agent_activities', []);
  await w.db.query('ALTER TABLE external_agent_calls DROP COLUMN provider', []);
  await w.db.query(
    "UPDATE keeco_schema_versions SET version=2 WHERE domain='external-agent-connections'",
    []
  );
  await w.db.query(
    "DELETE FROM keeco_domain_migrations WHERE domain='external-agent-connections' AND version>=3",
    []
  );
  const upgraded = await openExternalAgentStore(w.db);
  expect(await upgraded.find(w.input.runId, w.input.callId)).toMatchObject({
    id,
    state: 'completed',
    output: 'previous-result'
  });
  expect(await upgraded.thread(w.input.ownerId, w.input.sessionId, 'previous-binding')).toBe(
    'previous-thread'
  );
  expect(await upgraded.forProvider('claude-code').find(w.input.runId, w.input.callId)).toBeNull();
});

it('does not publish completion if owned process cleanup cannot be confirmed', async () => {
  const w = await world();
  const connection = new ClaudeConnection(w.config, w.all, async (input) => {
    const result = await w.runner(input);
    if (input.input) throw Object.assign(new Error('cleanup failed'), { code: 'EXTERNAL_UNKNOWN' });
    return result;
  });
  cleanup.push(() => connection.close());
  await expect(connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
});

it('enforces the host deadline while the runtime is unresponsive', async () => {
  const w = await world('hang');
  // Stub only pre-dispatch metadata probes so the 1000ms host deadline reliably
  // fires against the dispatched hanging process even under heavy CPU load.
  const runner: ClaudeProcessRunner = async (input) => {
    input.signal.throwIfAborted();
    if (input.args.includes('--version')) {
      return { code: 0, stdout: '2.1.302 (Claude Code)\n' };
    }
    if (input.args.includes('auth')) {
      return {
        code: 0,
        stdout: JSON.stringify({ loggedIn: true, configDirectory: input.env.CLAUDE_CONFIG_DIR })
      };
    }
    return w.runner(input);
  };
  const connection = new ClaudeConnection({ ...w.config, timeoutMs: 1000 }, w.all, runner);
  cleanup.push(() => connection.close());
  await expect(connection.run(w.input)).rejects.toMatchObject({ code: 'EXTERNAL_UNKNOWN' });
  expect(w.launches).toHaveLength(1);
  expect(w.launches[0]?.input).toBe(w.input.prompt);
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
});

it('fails without marking unknown when the host deadline expires before dispatch', async () => {
  const w = await world();
  let preDispatchAborted = false;
  const runner: ClaudeProcessRunner = async (input) => {
    input.signal.throwIfAborted();
    if (input.args.includes('--version')) {
      return { code: 0, stdout: '2.1.302 (Claude Code)\n' };
    }
    if (input.args.includes('auth')) {
      await new Promise<void>((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => {
            preDispatchAborted = true;
            reject(input.signal.reason);
          },
          { once: true }
        );
      });
    }
    return w.runner(input);
  };
  const connection = new ClaudeConnection({ ...w.config, timeoutMs: 1000 }, w.all, runner);
  cleanup.push(() => connection.close());
  await expect(connection.run(w.input)).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(preDispatchAborted).toBe(true);
  expect(w.launches).toHaveLength(0);
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('failed');
  expect(
    await w.connection.run({ ...w.input, callId: 'after-pre-dispatch-timeout' })
  ).toMatchObject({ state: 'completed' });
});

it('contributes strict tools through the same Cordis authorization and lifecycle gate', async () => {
  const w = await world();
  const ctx = new Context();
  const authority = { authorize: vi.fn(async () => w.input.ownerId) };
  const fiber = ctx.plugin(
    createClaudeCordisPlugin({
      config: w.config,
      store: w.all,
      runner: w.runner,
      runs: { getRun: async () => null },
      authority
    })
  );
  await fiber;
  const tools = ctx.claudeConnection.tools;
  const tool = tools.find((item) => item.id === CLAUDE_RUN_CAPABILITY)!;
  expect(tool.schema.safeParse({ prompt: 'task', executable: '/arbitrary/program' }).success).toBe(
    false
  );
  expect(tool.sideEffect).toBe('external-unknown');
  const run = {
    id: w.input.runId,
    workspaceId: newEntityId(),
    input: {
      principal: { tenantId: newEntityId(), subject: { kind: 'user', id: w.input.ownerId } },
      sessionContext: { sessionId: w.input.sessionId }
    }
  } as unknown as import('@keeco/agent-runtime').RunRecord;
  await expect(
    tool.run({ prompt: 'task' }, run, w.input.signal, { callId: w.input.callId })
  ).rejects.toThrow('authorization_revoked');
  expect(w.launches).toHaveLength(0);
  await fiber.dispose();
  expect(tools.every((item) => item.lifecycle?.active === false)).toBe(true);
  expect(authority.authorize).not.toHaveBeenCalled();
});

it('accepts a newer application major when the required structured interface remains compatible', async () => {
  const w = await world('future-version');
  const connection = new ClaudeConnection(w.config, w.all, w.runner);
  cleanup.push(() => connection.close());
  expect(await connection.run(w.input)).toMatchObject({ state: 'completed' });
});

it('publishes live text/tool snapshots and persists one terminal answer for recovery', async () => {
  const w = await world('presentation');
  const snapshots: Array<{
    provider?: string;
    value: { kind: string; status: string; text?: string };
  }> = [];
  await w.connection.run({
    ...w.input,
    present: async (x) => {
      snapshots.push(x);
    }
  });
  expect(snapshots.some((x) => x.value.kind === 'tool' && x.value.status === 'running')).toBe(true);
  const saved = await w.store.activities(w.input.sessionId);
  expect(saved.filter((x) => x.value.kind === 'message')).toHaveLength(2);
  expect(saved.filter((x) => x.value.phase === 'final_answer')).toHaveLength(1);
  expect(saved.find((x) => x.value.kind === 'tool')?.value).toMatchObject({
    status: 'succeeded',
    output: '文件内容'
  });
  expect(saved.every((x) => x.provider === 'claude-code')).toBe(true);
  expect(await w.all.forProvider('codex').activities(w.input.sessionId)).toEqual([]);
});

it('uses explicit-only bare MCP with API credentials and keeps the invocation token out of arguments', async () => {
  const w = await world();
  const connection = new ClaudeConnection(
    { ...w.config, apiCredentials: { apiKey: 'test-only', baseUrl: 'http://127.0.0.1:1' } },
    w.all,
    w.runner
  );
  cleanup.push(() => connection.close());
  const memory = vi.fn(() => ({ read: async () => ({}), write: async () => ({}) }));
  expect(await connection.run({ ...w.input, memory })).toMatchObject({ state: 'completed' });
  const launch = w.launches.at(-1)!;
  expect(launch.args).toContain('--bare');
  expect(launch.args).toContain('--restricted');
  expect(launch.args).not.toContain('--safe-mode');
  expect(memory).toHaveBeenCalledOnce();
  expect(launch.env.KEECO_MEMORY_TOKEN).toBeTruthy();
  expect(JSON.stringify(launch.args)).not.toContain(launch.env.KEECO_MEMORY_TOKEN!);
});

it('keeps OAuth in safe mode without claiming MCP memory support', async () => {
  const w = await world();
  const memory = vi.fn(() => ({ read: async () => ({}), write: async () => ({}) }));
  expect(await w.connection.run({ ...w.input, memory })).toMatchObject({ state: 'completed' });
  expect(memory).not.toHaveBeenCalled();
  expect(w.launches.at(-1)!.args).toContain('--safe-mode');
  expect(await w.connection.status()).toMatchObject({ memory: 'explicit-task-context-only' });
});
