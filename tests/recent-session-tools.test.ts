import { expect, it, vi } from 'vitest';
import {
  buildExecutionBinding,
  type ExecutionPrincipal,
  type WorkingRunIdentity
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { recentSessionTools } from '../packages/execution-plane/src/harness/recent-session-tools.js';
import { previewSessionRouting } from '../packages/execution-plane/src/harness/session-routing-preview.js';
import { registerDiscoveryFilter } from '../packages/execution-plane/src/harness/tool-visibility.js';

const principal: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  source: 'trusted-local',
  subject: { kind: 'user', id: 'owner' },
  delegatedBy: null,
  localOwnerAuthentication: {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date(1).toISOString() }
  }
};

function fixture(actor: ExecutionPrincipal = principal, names: string[] = []) {
  const binding = buildExecutionBinding({
    principal: actor,
    agent: null,
    model: null,
    tools: names.map((capability) => ({
      capability,
      capabilityVersion: '1',
      operations: [],
      plugin: null
    })),
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'test/v1'
  });
  const original = structuredClone(actor);
  if (original.localOwnerAuthentication)
    Object.assign(original.localOwnerAuthentication.proof, {
      verifiedAt: new Date(0).toISOString()
    });
  const run = (id: string): WorkingRunIdentity => ({
    id,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    executionKind: 'harness',
    status: 'succeeded',
    driverVersion: 1,
    leaseGeneration: 1,
    binding: { principal: original },
    input: {
      principal: original,
      sessionContext: {
        sessionId: 'session',
        sourceInputSeq: 3,
        policyRevision: 1,
        digest: 'history'
      }
    }
  });
  const store = {
    listRecentSessionRunIds: vi.fn(async () => ['new']),
    getWorkingIdentity: vi.fn(async (id: string) => run(id)),
    revalidateSessionRun: vi.fn(async (_id: string, _sessionId?: string) => ({
      ok: true as const
    })),
    listNativeUsedTools: vi.fn(async (id: string) => [id, 'shared'])
  };
  const read = (signal?: AbortSignal) => recentSessionTools(store, binding, 'session', 3, signal);
  return { binding, original, run, store, read };
}

it('previews only live, bound and mode-eligible operations even after historical success', async () => {
  const names = ['tools.load', 'notes.read', 'notes.update', 'notes.revoked', 'notes.search'];
  const { binding, store, read } = fixture(principal, names);
  const execute = vi.fn(async () => ({}));
  const operations = [...names, 'notes.unbound'].map((name) => ({ name, owner: 'notes' }));
  const tools = new Map<string, ToolDefinition>(
    operations.map(({ name }) => [
      name,
      {
        name,
        description: name === 'notes.search' ? 'Find quarterly reports' : 'Notes',
        parameters: { type: 'object' },
        executionPin: { capability: name },
        sideEffect: name === 'notes.update' ? 'idempotent' : 'none',
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
        execute
      }
    ])
  );
  const visible = new Set(['notes.read', 'notes.search', 'notes.update', 'notes.unbound']);
  const check = vi.fn(async () => visible);
  registerDiscoveryFilter(tools.get('tools.load')!, check);
  store.listNativeUsedTools.mockResolvedValue([
    'notes.unbound',
    'notes.read',
    'notes.update',
    'tools.load',
    'notes.revoked'
  ]);
  const recent = await read();
  const preview = (query: string) =>
    previewSessionRouting({
      binding,
      runId: 'next',
      mode: 'ask',
      lookup: (name) => tools.get(name),
      operations,
      recent,
      query,
      config: { minScore: 0, minOwnerShare: 0.6, topK: 5, maxBytes: 8192, maxTools: 5 }
    });
  expect((await preview('继续'))?.selected.map((s) => s.name)).toEqual(['notes.read']);
  expect((await preview('quarterly'))?.selected.map((s) => [s.name, s.source])).toEqual([
    ['notes.read', 'recent'],
    ['notes.search', 'route']
  ]);
  const search = tools.get('notes.search')!;
  Object.assign(search, { description: 'Find annual reports' });
  expect((await preview('quarterly'))?.routeBytes).toBe(0);
  expect((await preview('annual'))?.selected.at(-1)?.name).toBe(search.name);
  visible.delete(search.name);
  expect((await preview('annual'))?.selected.map((s) => s.name)).toEqual(['notes.read']);
  visible.add(search.name);
  check.mockRejectedValueOnce(new Error('policy unavailable'));
  expect((await preview('annual'))?.selected).toEqual([]);
  expect((await preview('annual'))?.selected.at(-1)?.name).toBe(search.name);
  visible.clear();
  expect((await preview('annual'))?.selected).toEqual([]);
  expect(check).toHaveBeenCalledTimes(8);
  expect(execute).not.toHaveBeenCalled();
});

it('allows fresh verification of the same local owner, preserving source order and failed slots', async () => {
  const { store, run, read } = fixture();
  store.listRecentSessionRunIds.mockResolvedValue(['new', 'failed', 'old', 'outside']);
  store.getWorkingIdentity.mockImplementation(async (id) =>
    id === 'failed' ? { ...run(id), status: 'failed' } : run(id)
  );
  expect(await read()).toEqual(['new', 'shared', 'old']);
  expect(store.listRecentSessionRunIds).toHaveBeenCalledWith({
    tenantId: 'tenant',
    workspaceId: 'workspace',
    userId: 'owner',
    sessionId: 'session',
    historyFromInputSeq: 3
  });
  expect(store.listNativeUsedTools.mock.calls).toEqual([['new'], ['old']]);
  expect(store.revalidateSessionRun).toHaveBeenCalledWith('old', 'session');
});

it('refuses changed identity, history, parent, tenant, workspace or execution before reading names', async () => {
  const { store, run, original, read } = fixture();
  const r = run('new');
  const context = r.input.sessionContext!;
  for (const patch of [
    { id: 'other' },
    { executionKind: 'legacy' },
    { tenantId: 'other' },
    { workspaceId: 'other' },
    { binding: null },
    { binding: { principal } },
    ...[{ sessionId: 'other' }, { sourceInputSeq: 2 }, { parentRunId: 'parent' }].map((change) => ({
      input: { ...r.input, sessionContext: { ...context, ...change } }
    }))
  ]) {
    store.getWorkingIdentity.mockResolvedValueOnce({ ...r, ...patch });
    expect(await read()).toEqual([]);
  }
  Object.assign(original.localOwnerAuthentication!, { deviceId: newEntityId() });
  expect(await read()).toEqual([]);
  expect(store.listNativeUsedTools).not.toHaveBeenCalled();
});

it('cannot reuse a membership reference after the underlying account changes', async () => {
  const { localOwnerAuthentication: _, ...user } = principal;
  const { original, read, store } = fixture({
    ...user,
    source: 'http-session',
    accountAuthentication: { kind: 'account-session', accountId: 'account', sessionId: 'login' }
  });
  expect(await read()).toEqual(['new', 'shared']);
  Object.assign(original.accountAuthentication!, { accountId: 'different' });
  expect(await read()).toEqual([]);
  expect(store.listNativeUsedTools).toHaveBeenCalledTimes(1);
});

it('discards hints if authority or identity changes while reading the ledger', async () => {
  const { binding, store, read, run } = fixture();
  let allowed = false;
  const check = vi.fn(async () =>
    allowed ? { ok: true as const } : { ok: false as const, reason: 'revoked', message: 'denied' }
  );
  const guarded = () =>
    recentSessionTools({ ...store, revalidateSessionRun: check }, binding, 'session', 3);
  expect(await guarded()).toEqual([]);
  expect(store.listNativeUsedTools).not.toHaveBeenCalled();
  allowed = true;
  store.listNativeUsedTools.mockImplementationOnce(async () => {
    allowed = false;
    return ['hidden'];
  });
  expect(await guarded()).toEqual([]);
  store.getWorkingIdentity
    .mockResolvedValueOnce(run('new'))
    .mockResolvedValueOnce({ ...run('new'), status: 'failed' });
  expect(await read()).toEqual([]);
  store.listNativeUsedTools.mockImplementationOnce(async () => {
    Object.assign(binding, { closureDigest: 'replaced' });
    return ['hidden'];
  });
  expect(await read()).toEqual([]);
});

it('requires all ports and an intact binding, drops failed reads and propagates cancellation', async () => {
  const { binding, store, read } = fixture();
  const { revalidateSessionRun: _, ...incomplete } = store;
  expect(await recentSessionTools(incomplete, binding, 'session', 3)).toEqual([]);
  expect(
    await recentSessionTools(store, { ...binding, closureDigest: 'changed' }, 'session', 3)
  ).toEqual([]);
  expect(store.listRecentSessionRunIds).not.toHaveBeenCalled();
  store.listNativeUsedTools.mockRejectedValueOnce(new Error('unavailable'));
  expect(await read()).toEqual([]);
  const controller = new AbortController();
  store.listNativeUsedTools.mockImplementationOnce(async () => {
    controller.abort(new Error('cancel'));
    return ['hidden'];
  });
  await expect(read(controller.signal)).rejects.toThrow('cancel');
});
