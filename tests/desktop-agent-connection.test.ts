import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { DesktopAgentConnection, openExternalAgentStore } from '@keeco/plugins/external-agents';
import type { DesktopHostFactory } from '../packages/plugins/src/modules/external-agents/desktop-host.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world(
  provider: 'zcode' | 'workbuddy' | 'deepseek-harness' | 'hermes-agent' | 'openclaw',
  mode = ''
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-desktop-agent-test-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.asar'), 'test package binding');
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const all = await openExternalAgentStore(db),
    store = all.forProvider(provider);
  const launches: Parameters<DesktopHostFactory>[0][] = [];
  let cancelCount = 0;
  let markCancelReady!: () => void;
  const cancelReady = new Promise<void>((resolve) => {
    markCancelReady = resolve;
  });
  const factory: DesktopHostFactory = async (input) => {
    launches.push(input);
    return {
      verify: async () => {
        if (mode === 'auth') throw new Error('external_agent_internal_auth_required');
      },
      close: async () => {
        if (mode === 'cleanup') throw new Error('external_agent_cleanup_unconfirmed');
      },
      protocol: {
        prepare: async () => 'external-session',
        execute: async (_prompt, _id, bound) => {
          await bound('external-task', 'external-session');
          if (mode === 'presentation') {
            if (provider === 'zcode') {
              input.onActivity?.({
                protocol: 'zcode',
                value: {
                  type: 'model.streaming',
                  payload: { kind: 'text_delta', assistantMessageId: 'm', delta: '正在检查' }
                }
              });
              input.onActivity?.({
                protocol: 'zcode',
                value: {
                  type: 'tool.updated',
                  payload: { kind: 'started', toolCallId: 'read', toolName: 'Read' }
                }
              });
            } else if (provider === 'openclaw') {
              await input.fileIO!.read('missing.txt').catch(() => {});
              input.onActivity?.({
                protocol: 'a2a',
                value: { artifacts: [{ artifactId: 'a', parts: [{ text: '正在检查' }] }] }
              });
            } else {
              input.onActivity?.({
                protocol: 'acp',
                value: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '正在检查' }
                }
              });
              input.onActivity?.({
                protocol: 'acp',
                value: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'read',
                  title: 'Read',
                  kind: 'read'
                }
              });
            }
            await new Promise((done) => setTimeout(done, 150));
            if (provider === 'zcode')
              input.onActivity?.({
                protocol: 'zcode',
                value: {
                  type: 'tool.updated',
                  payload: {
                    kind: 'result',
                    toolCallId: 'read',
                    result: { success: true, output: 'data' }
                  }
                }
              });
            else if (provider !== 'openclaw')
              input.onActivity?.({
                protocol: 'acp',
                value: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'read',
                  status: 'completed',
                  rawOutput: 'data'
                }
              });
          }
          if (mode === 'native-concurrent') {
            const writes = await Promise.allSettled([
              input.fileIO!.write('code.ts', 'first change'),
              input.fileIO!.write('code.ts', 'second change')
            ]);
            return { state: 'completed', output: writes.map((write) => write.status).join(',') };
          }
          if (mode === 'native-write') {
            expect(input.nativeConfiguration).toBe(true);
            if (provider !== 'workbuddy') expect(input.nativeAcp?.args).toEqual(['acp']);
            expect(input.apiCredentials).toBeUndefined();
            expect(input.model).toBe('');
            let written = false;
            try {
              await input.fileIO!.write('code.ts', 'approved content');
              written = true;
            } catch {
              /* Peer receives a denial, not an implicit grant. */
            }
            return { state: 'completed', output: JSON.stringify({ written }) };
          }
          if (mode === 'write' || mode === 'write-repeat') {
            const request = {
              requestId: 'ask',
              toolCallId: 'write',
              toolName: 'Write',
              input: { file_path: 'code.ts', content: 'approved content' }
            };
            const decision =
              mode === 'write-repeat'
                ? (
                    await Promise.all([
                      input.requestPermission!(request),
                      input.requestPermission!({ ...request, requestId: 'repeat' })
                    ])
                  ).every(Boolean)
                : await input.requestPermission!(request);
            if (decision) await writeFile(join(input.cwd, 'code.ts'), 'approved content');
            const duplicate = await input.requestPermission!(request);
            return { state: 'completed', output: JSON.stringify({ decision, duplicate }) };
          }
          if (mode === 'lost') throw new Error('transport closed');
          if (mode === 'cancel')
            await new Promise<void>((_resolve, reject) => {
              input.signal.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true
              });
              markCancelReady();
            });
          return { state: 'completed', output: 'real task output' };
        },
        cancel: async () => {
          cancelCount++;
          return false;
        }
      }
    };
  };
  const config = {
    provider,
    executable: process.execPath,
    entrypoint: join(root, 'app.asar'),
    resourceRoot: root,
    home: join(root, 'profile'),
    workspaceRoot: join(root, 'work'),
    writable: mode === 'write' || mode === 'write-repeat' || mode.startsWith('native-'),
    timeoutMs: 5000,
    ...(mode.startsWith('native-')
      ? {
          nativeConfiguration: true,
          ...(['deepseek-harness', 'hermes-agent'].includes(provider)
            ? { nativeAcp: { args: ['acp'], readRoots: [], stateRoots: [] } }
            : {})
        }
      : {
          model: 'test-model',
          apiCredentials: { baseUrl: 'https://example.com/v1', apiKey: 'never-log-this' }
        }),
    egressHosts: ['https://example.com']
  };
  const connection = new DesktopAgentConnection(config, all, factory);
  cleanup.push(() => connection.close());
  const controller = new AbortController();
  const input = {
    ownerId: owner.ownerId,
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'request-1',
    prompt: 'explicit task',
    executionScope: { tenantId: newEntityId(), workspaceId: newEntityId() },
    signal: controller.signal,
    authorize: vi.fn(async () => {})
  };
  return {
    root,
    db,
    config,
    all,
    store,
    connection,
    launches,
    input,
    controller,
    cancelReady,
    canceled: () => cancelCount
  };
}
it.skipIf(process.platform !== 'darwin')(
  'serializes concurrent native file approvals against the latest committed baseline',
  async () => {
    const w = await world('workbuddy', 'native-concurrent');
    const previews: Array<unknown> = [];
    const result = await w.connection.run({
      ...w.input,
      approveFile: async (request) => {
        previews.push({ before: request.before, after: request.after });
        return previews.length === 1;
      }
    });
    expect(result.output).toContain('fulfilled,rejected');
    expect(previews).toEqual([
      { before: null, after: 'first change' },
      { before: 'first change', after: 'second change' }
    ]);
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(w.launches[0]!.cwd, 'code.ts'), 'utf8')).toBe('first change');
  }
);
it.skipIf(process.platform !== 'darwin').each(
  (['workbuddy', 'deepseek-harness', 'hermes-agent'] as const).flatMap((provider) =>
    ['approve', 'reject', 'changed', 'revoked', 'aborted', 'no-handler'].map((scenario) => ({
      provider,
      scenario
    }))
  )
)(
  'native host file writes require exact live KeeCo approval: $provider $scenario',
  async ({ provider, scenario }) => {
    const w = await world(provider, 'native-write');
    const approveFile = vi.fn(async (request) => {
      const { readFile } = await import('node:fs/promises');
      expect(
        await readFile(join(request.workspace, request.path), 'utf8').catch(() => null)
      ).toBeNull();
      expect(request).toMatchObject({ before: null, after: 'approved content', path: 'code.ts' });
      if (scenario === 'changed')
        await writeFile(join(request.workspace, request.path), 'user edit');
      if (scenario === 'revoked') w.input.authorize.mockRejectedValue(new Error('revoked'));
      if (scenario === 'aborted') w.controller.abort();
      return scenario !== 'reject';
    });
    const result = w.connection.run({
      ...w.input,
      ...(scenario === 'no-handler' ? {} : { approveFile })
    });
    if (scenario === 'revoked' || scenario === 'aborted') await expect(result).rejects.toThrow();
    else
      expect((await result).output).toContain(JSON.stringify({ written: scenario === 'approve' }));
    expect(approveFile).toHaveBeenCalledTimes(scenario === 'no-handler' ? 0 : 1);
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(w.launches[0]!.cwd, 'code.ts'), 'utf8').catch(() => null)).toBe(
      scenario === 'approve' ? 'approved content' : scenario === 'changed' ? 'user edit' : null
    );
  }
);
it.each(['approve', 'reject', 'changed', 'revoked', 'aborted', 'no-handler'])(
  'binds file approval to the live invocation and unchanged contents: %s',
  async (scenario) => {
    const w = await world('workbuddy', 'write');
    const approveFile = vi.fn(async (request) => {
      expect(request).toMatchObject({
        provider: 'workbuddy',
        before: null,
        after: 'approved content',
        path: 'code.ts'
      });
      expect(request.id).toMatch(/^[0-9a-f-]{14}7/);
      if (scenario === 'changed')
        await writeFile(join(request.workspace, request.path), 'user edit');
      if (scenario === 'revoked') w.input.authorize.mockRejectedValue(new Error('revoked'));
      if (scenario === 'aborted') w.controller.abort();
      return scenario !== 'reject';
    });
    const invocation = w.connection.run({
      ...w.input,
      ...(scenario === 'no-handler' ? {} : { approveFile })
    });
    if (scenario === 'revoked' || scenario === 'aborted') {
      await expect(invocation).rejects.toThrow();
    } else {
      const result = await invocation;
      expect(result.output).toContain(`"decision":${scenario === 'approve'}`);
      expect(result.output).toContain('"duplicate":false');
    }
    expect(approveFile).toHaveBeenCalledTimes(scenario === 'no-handler' ? 0 : 1);
    const { readFile } = await import('node:fs/promises');
    const contents = await readFile(join(w.launches[0]!.cwd, 'code.ts'), 'utf8').catch(() => null);
    expect(contents).toBe(
      scenario === 'approve' ? 'approved content' : scenario === 'changed' ? 'user edit' : null
    );
  }
);
it.each(['zcode', 'workbuddy'] as const)(
  '%s executes through the owned ledger and deduplicates exact tasks',
  async (provider) => {
    const w = await world(provider);
    expect(await w.connection.run(w.input)).toMatchObject({
      provider,
      state: 'completed',
      output: 'real task output'
    });
    expect(await w.connection.run(w.input)).toMatchObject({ duplicate: true });
    expect(w.launches).toHaveLength(1);
    expect(await w.store.find(w.input.runId, w.input.callId)).toMatchObject({
      threadId: 'external-session',
      turnId: 'external-task',
      state: 'completed'
    });
    await expect(w.connection.run({ ...w.input, prompt: 'different' })).rejects.toThrow(
      'call_conflict'
    );
    expect(
      await w.all.forProvider(provider === 'zcode' ? 'workbuddy' : 'zcode').forRun(w.input.runId)
    ).toEqual([]);
  }
);
it('refuses missing authority before launching and rejects symlink profiles', async () => {
  const w = await world('zcode');
  w.input.authorize.mockRejectedValueOnce(new Error('revoked'));
  await expect(w.connection.run(w.input)).rejects.toThrow('revoked');
  expect(w.launches).toHaveLength(0);
  await mkdir(w.config.home);
  await symlink(w.root, join(w.config.home, w.input.ownerId));
  await expect(w.connection.run(w.input)).rejects.toThrow('profile_symlink');
});
it.each(['lost', 'cleanup'])(
  'preserves unknown after %s and never automatically replays it',
  async (mode) => {
    const w = await world('workbuddy', mode);
    await expect(w.connection.run(w.input)).rejects.toThrow('outcome_unknown');
    expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('unknown');
    await expect(w.connection.run({ ...w.input, callId: 'second' })).rejects.toThrow(
      'outcome_unknown'
    );
    expect(w.launches).toHaveLength(1);
    expect(await w.connection.reconcile(w.input)).toMatchObject({ unresolved: 1, retried: false });
  }
);
it('does not dispatch when the internal service is anonymous', async () => {
  const w = await world('workbuddy', 'auth');
  await expect(w.connection.run(w.input)).rejects.toThrow('internal_auth_required');
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('failed');
});
it('requests cancellation but does not claim an unconfirmed external stop', async () => {
  const w = await world('zcode', 'cancel');
  const result = w.connection.run(w.input);
  await w.cancelReady;
  w.controller.abort();
  await expect(result).rejects.toThrow('outcome_unknown');
  expect(w.canceled()).toBe(1);
});
it('keeps a confirmed terminal receipt even if authorization changes before returning it', async () => {
  const w = await world('zcode');
  w.input.authorize.mockImplementation(async () => {
    if ((await w.store.find(w.input.runId, w.input.callId))?.state === 'completed')
      throw new Error('revoked');
  });
  await expect(w.connection.run(w.input)).rejects.toThrow('result_authorization_revoked');
  expect((await w.store.find(w.input.runId, w.input.callId))?.state).toBe('completed');
});

it('uses only an active project grant and revalidates it before approving a change', async () => {
  const w = await world('zcode', 'write');
  const project = join(w.root, 'existing-project');
  await mkdir(project);
  let active = true;
  const validate = vi.fn(async () => {
    if (!active) throw new Error('project_grant_revoked');
  });
  const result = await w.connection
    .run({
      ...w.input,
      project: { id: newEntityId(), path: project, validate },
      approveFile: async () => {
        active = false;
        return true;
      }
    })
    .catch((error) => error);
  expect(w.launches[0]?.cwd).toBe(project);
  expect(w.launches[0]?.protectProject).toBe(true);
  expect(validate.mock.calls.length).toBeGreaterThan(1);
  expect(result).toBeInstanceOf(Error);
});

it('coalesces repeated permission checks for one call without reusing approval after the write', async () => {
  const w = await world('zcode', 'write-repeat');
  const approveFile = vi.fn(async () => true);
  const result = await w.connection.run({ ...w.input, approveFile });
  expect(approveFile).toHaveBeenCalledOnce();
  expect(String(result.output)).toContain(JSON.stringify({ decision: true, duplicate: false }));
});

it.each(['zcode', 'workbuddy', 'deepseek-harness', 'hermes-agent', 'openclaw'] as const)(
  '%s publishes provider-scoped live activities and recoverable terminal snapshots',
  async (provider) => {
    const w = await world(provider, 'presentation');
    const snapshots: Array<{
      provider?: string;
      value: { kind: string; status: string; text?: string };
    }> = [];
    const result = await w.connection.run({
      ...w.input,
      present: async (x) => {
        snapshots.push(x);
      }
    });
    expect(result.state).toBe('completed');
    expect(snapshots.some((x) => x.value.kind === 'message' && x.value.text === '正在检查')).toBe(
      true
    );
    const saved = await w.store.activities(w.input.sessionId);
    expect(saved.every((x) => x.provider === provider)).toBe(true);
    expect(saved.filter((x) => x.value.phase === 'final_answer')).toHaveLength(1);
    expect(saved.filter((x) => x.value.kind === 'tool')).toHaveLength(1);
    if (provider === 'openclaw')
      expect(saved.find((x) => x.value.kind === 'tool')?.value).toMatchObject({
        status: 'failed',
        evidence: 'keeco-observed'
      });
    else
      expect(snapshots.some((x) => x.value.kind === 'tool' && x.value.status === 'running')).toBe(
        true
      );
    expect(await w.all.forProvider('codex').activities(w.input.sessionId)).toEqual([]);
    expect(await w.store.activities(newEntityId())).toEqual([]);
    const reopened = (await openExternalAgentStore(w.db)).forProvider(provider);
    expect((await reopened.activities(w.input.sessionId)).map((x) => x.id)).toEqual(
      saved.map((x) => x.id)
    );
  }
);
