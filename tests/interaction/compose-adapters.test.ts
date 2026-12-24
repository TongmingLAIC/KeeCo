import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { defineNativeToolDefinitions } from '@keeco/execution-plane';
import { publicWebLookup, searchToolCatalog } from '@keeco/plugins/sessions';
import { websearchTools } from '@keeco/plugins/websearch';
import type { RunRecord, RunStore, ExecutionBinding } from '@keeco/agent-runtime';
import {
  BROWSER_TOOL_WHITELIST,
  type BrowserToolContext,
  type ToolInvoke
} from '@keeco/plugins/browser';
import {
  ActiveBrowserResources,
  browserNativeToolSpecs,
  createArtifactOwnedAttachmentPort,
  createBrowserToolInvoker,
  createLedgerAuthoritySource,
  type InteractionIdentityDirectory
} from '../../apps/api/src/interaction-compose.js';

/**
 * WP07 slice A adapters: the production glue between the interaction stack
 * and the artifact / run-ledger planes. Every case asserts the fail-closed
 * boundary (unknown owner, dead run, revoked session, missing pointer), not
 * just the happy path.
 */

const sha256 = (bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * In-memory account directory with DELIBERATELY DISTINCT id spaces — the
 * legacy user id never doubles as the authoritative account id (AGENTS.md
 * accountId 边界). A fake where accountId === userId would hide exactly the
 * identity-space confusion these adapters exist to prevent.
 */
function fakeAccountDirectory(world: {
  accounts?: Record<string, { userId: string; tenantId: string }>;
  users?: Record<string, string>;
  proofs?: Array<{ accountId: string; sessionId: string }>;
}): InteractionIdentityDirectory {
  const accounts = world.accounts ?? {};
  const users = world.users ?? {};
  const proofs = new Set(
    (world.proofs ?? []).map((proof) => `${proof.accountId}:${proof.sessionId}`)
  );
  return {
    kind: 'account',
    async subjectOfAuthentication(auth) {
      return proofs.has(`${auth.accountId}:${auth.sessionId}`) && accounts[auth.accountId]
        ? auth.accountId
        : null;
    },
    async subjectOfUser(userId) {
      const accountId = users[userId];
      return accountId && accounts[accountId] ? accountId : null;
    },
    async ownerContextOfSubject(accountId) {
      return accounts[accountId] ?? null;
    }
  };
}

function portWithAccounts(accounts: Record<string, { userId: string; tenantId: string }>): {
  port: ReturnType<typeof createArtifactOwnedAttachmentPort>;
  identity: InteractionIdentityDirectory;
} {
  const identity = fakeAccountDirectory({ accounts });
  return {
    identity,
    port: createArtifactOwnedAttachmentPort({
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      identity
    })
  };
}

describe('createArtifactOwnedAttachmentPort', () => {
  // Account ids and their owner USER ids are distinct id spaces throughout.
  const owner = newEntityId();
  const stranger = newEntityId();
  const crossTenant = newEntityId();
  const accounts = {
    [owner]: { userId: newEntityId(), tenantId: 'tenant-a' },
    [stranger]: { userId: newEntityId(), tenantId: 'tenant-a' },
    [crossTenant]: { userId: newEntityId(), tenantId: 'tenant-b' }
  } as Record<string, { userId: string; tenantId: string }>;

  it('write → open round-trips bytes through the artifact plane', async () => {
    const { port } = portWithAccounts(accounts);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const written = await port.write({
      ownerSubjectId: owner,
      runId: newEntityId(),
      mimeType: 'image/png',
      byteSize: bytes.length,
      digest: sha256(bytes),
      bytes
    });
    const opened = await port.open({ attachmentId: written.attachmentId, asSubjectId: owner });
    if ('refused' in opened) throw new Error(`refused: ${opened.refused}`);
    expect([...opened.bytes]).toEqual([1, 2, 3, 4]);
    expect(opened.mimeType).toBe('image/png');
    expect(opened.digest).toBe(sha256(bytes));
  });

  it('re-writing identical content is idempotent (same attachment id)', async () => {
    const { port } = portWithAccounts(accounts);
    const bytes = new TextEncoder().encode('same-bytes');
    const input = {
      ownerSubjectId: owner,
      runId: newEntityId(),
      mimeType: 'text/plain',
      byteSize: bytes.length,
      digest: sha256(bytes),
      bytes
    };
    const first = await port.write(input);
    const second = await port.write(input);
    expect(second.attachmentId).toBe(first.attachmentId);
  });

  it('coalesces concurrent identical writes and gives reaped content a new artifact identity', async () => {
    const { port } = portWithAccounts(accounts);
    const bytes = new TextEncoder().encode('concurrent-frame');
    const input = {
      ownerSubjectId: owner,
      runId: newEntityId(),
      mimeType: 'image/png',
      byteSize: bytes.length,
      digest: sha256(bytes),
      bytes
    };
    const writes = await Promise.all(Array.from({ length: 20 }, () => port.write(input)));
    expect(new Set(writes.map((w) => w.attachmentId)).size).toBe(1);
    const independent = await port.write({ ...input, runId: newEntityId() });
    expect(independent.attachmentId).not.toBe(writes[0]!.attachmentId);
    await port.remove!({ ownerSubjectId: owner, attachmentId: writes[0]!.attachmentId });
    const reappeared = await port.write(input);
    expect(reappeared.attachmentId).not.toBe(writes[0]!.attachmentId);
    expect(
      await port.open({ asSubjectId: owner, attachmentId: reappeared.attachmentId })
    ).toHaveProperty('bytes');
    expect(
      await port.open({ asSubjectId: owner, attachmentId: independent.attachmentId })
    ).toHaveProperty('bytes');
  });

  it('an unknown owner cannot write; a stranger cannot open (not-owner), unknown ids are not-found', async () => {
    const { port } = portWithAccounts(accounts);
    await expect(
      port.write({
        ownerSubjectId: newEntityId(),
        runId: newEntityId(),
        mimeType: 'image/png',
        byteSize: 1,
        digest: sha256(new Uint8Array([9])),
        bytes: new Uint8Array([9])
      })
    ).rejects.toThrow(/owner_unknown/);

    const bytes = new Uint8Array([7]);
    const written = await port.write({
      ownerSubjectId: owner,
      runId: newEntityId(),
      mimeType: 'image/png',
      byteSize: 1,
      digest: sha256(bytes),
      bytes
    });
    const strangerView = await port.open({
      attachmentId: written.attachmentId,
      asSubjectId: stranger
    });
    expect('refused' in strangerView && strangerView.refused).toBe('not-owner');
    // Cross-tenant reads see nothing at all — no existence leak.
    const otherTenantView = await port.open({
      attachmentId: written.attachmentId,
      asSubjectId: crossTenant
    });
    expect('refused' in otherTenantView && otherTenantView.refused).toBe('not-found');
    const unknown = await port.open({
      attachmentId: newEntityId(),
      asSubjectId: owner
    });
    expect('refused' in unknown && unknown.refused).toBe('not-found');
    const unknownAccount = await port.open({
      attachmentId: written.attachmentId,
      asSubjectId: newEntityId()
    });
    expect('refused' in unknownAccount && unknownAccount.refused).toBe('not-found');
  });
});

/** Minimal RunRecord fixture; only the fields the adapters read are varied. */
function runRecord(overrides: {
  status?: RunRecord['status'];
  binding?: ExecutionBinding | null;
  principal?: RunRecord['input']['principal'];
  sessionContext?: RunRecord['input']['sessionContext'];
  updatedAt?: Date;
}): RunRecord {
  const binding = (
    overrides.binding === undefined ? { bindingId: 'binding-1' } : overrides.binding
  ) as ExecutionBinding;
  return {
    id: newEntityId(),
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    idempotencyKey: 'key',
    idempotencyDigest: 'digest',
    binding,
    authority: 'harness',
    status: overrides.status ?? 'running',
    input: {
      ...(overrides.principal === undefined ? {} : { principal: overrides.principal }),
      ...(overrides.sessionContext === undefined
        ? {}
        : { sessionContext: overrides.sessionContext }),
      prompt: 'browse',
      tools: []
    },
    output: null,
    failure: null,
    budget: { maxCalls: 10, maxAttemptsPerCall: null, runDeadlineMs: null },
    usage: { callsCreated: 0, attemptsCreated: 0 },
    leaseGeneration: 1,
    barrier: { active: false, reason: null, targetCheckpointId: null },
    driverState: null,
    driverVersion: 0,
    createdAt: new Date('2026-10-14T00:00:00Z'),
    updatedAt: overrides.updatedAt ?? new Date('2026-10-14T00:01:00Z')
  } as unknown as RunRecord;
}

function storeWith(runs: RunRecord[], sessionOk = true) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> = {
    getRun: async (runId) => byId.get(runId) ?? null,
    revalidateSessionRun: async () =>
      sessionOk ? { ok: true } : { ok: false, reason: 'revoked', message: 'session revoked' }
  };
  return store;
}

const principalOf = (userId: string) => ({
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  subject: { kind: 'user' as const, id: userId },
  source: 'http-session' as const,
  delegatedBy: null
});

/** Directory where legacy user-N resolves to the DISTINCT account acct-N. */
const directoryOf = (userIds: string[]) => {
  const users: Record<string, string> = {};
  const accounts: Record<string, { userId: string; tenantId: string }> = {};
  for (const userId of userIds) {
    const accountId = `acct-${userId}`;
    users[userId] = accountId;
    accounts[accountId] = { userId, tenantId: 'tenant-a' };
  }
  return fakeAccountDirectory({ accounts, users });
};

describe('createLedgerAuthoritySource', () => {
  it('resolves facts for a live session run with a principal', async () => {
    const run = runRecord({
      principal: principalOf('user-1'),
      sessionContext: {
        sessionId: 's1',
        policyRevision: 7,
        digest: 'd',
        sourceInputSeq: 1,
        sections: []
      }
    });
    const source = createLedgerAuthoritySource({
      runStore: storeWith([run]),
      directory: directoryOf(['user-1'])
    });
    const resolved = await source.resolve({ runId: run.id });
    if ('refused' in resolved) throw new Error('unexpected refusal');
    expect(resolved.facts).toEqual({
      // The AUTHORITATIVE account id, never the legacy user id in the subject.
      subjectId: 'acct-user-1',
      policyRevision: 'session-policy:7',
      grantRef: `run:${run.id}`,
      selection: {}
    });
    expect(resolved.epoch).toBe(await source.currentEpoch(run.id));
  });

  it('a trusted-local run without session context derives run-authority policy', async () => {
    const run = runRecord({ principal: principalOf('user-2') });
    const source = createLedgerAuthoritySource({
      runStore: storeWith([run]),
      directory: directoryOf(['user-2'])
    });
    const resolved = await source.resolve({ runId: run.id });
    if ('refused' in resolved) throw new Error('unexpected refusal');
    expect(resolved.facts.policyRevision).toBe('run-authority:harness');
  });

  it('a run whose principal resolves to NO authoritative account refuses (fail-closed)', async () => {
    const run = runRecord({ principal: principalOf('user-orphan') });
    const source = createLedgerAuthoritySource({
      runStore: storeWith([run]),
      // Directory knows nothing about user-orphan — no fallback id space.
      directory: directoryOf(['user-1'])
    });
    const resolved = await source.resolve({ runId: run.id });
    expect('refused' in resolved && resolved.refused.kind).toBe('revoked');
    expect(await source.currentEpoch(run.id)).toBe('revoked');
  });

  it('dead runs, missing bindings, principal-less runs and revoked sessions all refuse, and the epoch moves', async () => {
    const dead = runRecord({ principal: principalOf('u'), status: 'succeeded' });
    const unbound = runRecord({ principal: principalOf('u'), binding: null });
    const unauthenticated = runRecord({});
    const revokedSession = runRecord({
      principal: principalOf('u'),
      sessionContext: {
        sessionId: 's1',
        policyRevision: 1,
        digest: 'd',
        sourceInputSeq: 1,
        sections: []
      }
    });
    const live = runRecord({ principal: principalOf('u') });

    const base = storeWith([dead, unbound, unauthenticated, revokedSession]);
    const directory = directoryOf(['u']);
    for (const run of [dead, unbound, unauthenticated]) {
      const source = createLedgerAuthoritySource({ runStore: base, directory });
      const resolved = await source.resolve({ runId: run.id });
      expect('refused' in resolved && resolved.refused.kind).toBe('revoked');
      expect(await source.currentEpoch(run.id)).toBe('revoked');
    }

    const revokedStore = storeWith([revokedSession, live], false);
    const source = createLedgerAuthoritySource({ runStore: revokedStore, directory });
    expect('refused' in (await source.resolve({ runId: revokedSession.id }))).toBe(true);
    expect(await source.currentEpoch(revokedSession.id)).toBe('revoked');
    // A run WITHOUT session context is unaffected by the session verdict.
    const stillLive = await source.resolve({ runId: live.id });
    expect('refused' in stillLive).toBe(false);
  });
});

describe('ActiveBrowserResources', () => {
  it('routes per run, moves on re-open, clears on close', () => {
    const active = new ActiveBrowserResources();
    const run = newEntityId();
    expect(active.resourceIdFor(run)).toBeUndefined();
    active.set(run, 'res-1');
    expect(active.resourceIdFor(run)).toBe('res-1');
    active.set(run, 'res-2');
    expect(active.resourceIdFor(run)).toBe('res-2');
    active.clear(run);
    expect(active.resourceIdFor(run)).toBeUndefined();
  });

  it('stays bounded: the oldest entry evicts beyond the cap', () => {
    const active = new ActiveBrowserResources();
    const first = newEntityId();
    for (let index = 0; index <= 1024; index += 1) {
      active.set(index === 0 ? first : newEntityId(), newEntityId());
    }
    expect(active.resourceIdFor(first)).toBeUndefined();
  });
});

describe('browserNativeToolSpecs', () => {
  it('only overlaps isolated lookups after model completion and retains their effect classification', () => {
    const tools = defineNativeToolDefinitions({
      specs: browserNativeToolSpecs(),
      runFor: async () => runRecord({ principal: principalOf('user-9') }),
      invoke: async () => ({})
    });
    const lookup = { url: 'https://example.org/', temporary: true };
    const parallel = tools.filter((tool) => tool.isConcurrencySafe?.(lookup));
    expect(parallel.map((tool) => tool.name)).toEqual(['browser.open']);
    const open = parallel[0]!;
    expect(open.sideEffect).toBe('external-unknown');
    expect(open.streamingRead).toBeUndefined();
    for (const args of [
      { url: lookup.url },
      { ...lookup, temporary: 'true' },
      { ...lookup, attachRef: 'host' },
      { ...lookup, providerId: 'remote' },
      { ...lookup, url: 'http://localhost/' },
      { ...lookup, url: 'https://user:password@example.org/' }
    ])
      expect(open.isConcurrencySafe?.(args)).toBe(false);
  });

  it('discovers a public news source alongside tools that search local data', () => {
    const catalog = [
      ...['session.search', 'project.search', 'data.search'].map((id) => ({
        id,
        description: 'Search local records',
        inputSchema: {}
      })),
      ...browserNativeToolSpecs().map((tool) => ({
        id: tool.id,
        description: tool.description,
        inputSchema: tool.schema
      }))
    ];
    const withWeb = [
      ...catalog,
      ...websearchTools({ web: () => null }).map(({ id, description }) => ({ id, description }))
    ];
    for (const query of [
      '帮我拿一下今天的新闻',
      '新闻 网络搜索 实时资讯 web search news',
      'Deepseek上市有消息吗？',
      '上网查实时行情',
      'web search'
    ]) {
      expect(publicWebLookup(query)).toBe('search');
      expect(searchToolCatalog(catalog, { query, limit: 1 }).loadedTools).toEqual(['browser.open']);
      expect(searchToolCatalog(withWeb, { query, limit: 1 }).loadedTools).toEqual(['web.search']);
    }
    for (const query of ['搜索会话中的新闻', 'session search news', 'session.search']) {
      expect(publicWebLookup(query)).toBeUndefined();
      expect(searchToolCatalog(withWeb, { query, limit: 1 }).loadedTools).toEqual([
        'session.search'
      ]);
    }
    expect(publicWebLookup('核对 https://news.example.org/')).toBe('fetch');
    for (const query of [
      '不用联网，帮我总结这段新闻',
      '离线整理 https://news.example.org/',
      'Do not browse for news',
      '更新文档',
      '整理最新文件',
      '起草新闻稿'
    ])
      expect(publicWebLookup(query)).toBeUndefined();
  });
  it('keeps trusted invocation identity out of the model-facing arguments', () => {
    const action = browserNativeToolSpecs().find((spec) => spec.id === 'browser.act')!;
    expect(action.schema.properties).not.toHaveProperty('invocationId');
    expect(action.schema.required).not.toContain('invocationId');
  });
  it('projects the whole whitelist with the side-effect vocabulary mapping', () => {
    const specs = browserNativeToolSpecs();
    expect(specs.map((spec) => spec.id)).toEqual(BROWSER_TOOL_WHITELIST.map((tool) => tool.id));
    const reads = new Set(
      BROWSER_TOOL_WHITELIST.filter((tool) => tool.sideEffect === 'read').map((tool) => tool.id)
    );
    for (const spec of specs)
      expect(spec.sideEffect).toBe(reads.has(spec.id) ? 'none' : 'external-unknown');
  });
});

describe('createBrowserToolInvoker', () => {
  it('rejects a refused open with the original reason and recovery', async () => {
    const error = {
      code: 'capability_unavailable',
      message: 'Chromium unavailable',
      recovery: 'reconfigure'
    };
    const active = new ActiveBrowserResources();
    const run = runRecord({ principal: principalOf('user-9') });
    const invoke = createBrowserToolInvoker({
      invoke: async () => ({ opened: false, dispatchRefused: true, error }),
      activeResources: active,
      directory: directoryOf(['user-9'])
    });
    await expect(invoke('browser.open', {}, run)).rejects.toMatchObject({
      code: 'DISPATCH_REFUSED',
      message: JSON.stringify(error)
    });
    expect(active.resourceIdFor(run.id)).toBeUndefined();
  });
  it.each([
    ['restore_browser_connection', 'browser_lease_unavailable'],
    ['wait_for_browser_handback', 'browser_control_held']
  ])('returns a distinct tool receipt for %s', async (recovery, code) => {
    const error = { code: 'resource_busy', message: 'The browser needs intervention', recovery };
    const activeResources = new ActiveBrowserResources();
    const run = runRecord({ principal: principalOf('user-9') });
    activeResources.set(run.id, 'res-9');
    const invoke = createBrowserToolInvoker({
      invoke: async () => ({ error }),
      activeResources,
      directory: directoryOf(['user-9'])
    });
    await expect(invoke('browser.tabs', {}, run)).rejects.toMatchObject({
      code,
      message: JSON.stringify(error)
    });
  });

  it('derives scope/run context from the ledger run and maintains the pointer', async () => {
    const active = new ActiveBrowserResources();
    const seen: Array<{ id: string; context: BrowserToolContext }> = [];
    const invoke: ToolInvoke = async (id, _args, context) => {
      seen.push({ id, context });
      if (id === 'browser.open')
        return { opened: true, resourceId: 'res-9', navigation: null, observation: null };
      if (id === 'browser.close') return { inFlight: 0, closed: true, leftovers: [] };
      return { ok: true };
    };
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-9'])
    });
    const run = runRecord({ principal: principalOf('user-9') });

    await expect(invoker('browser.observe', {}, run)).rejects.toThrow(/browser_resource_required/);

    await invoker('browser.open', { url: 'https://example.test/' }, run);
    expect(seen.at(-1)?.context).toMatchObject({
      scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
      run: {
        runId: run.id,
        subjectId: 'acct-user-9',
        policyRevision: 'run-authority:harness',
        grantRef: `run:${run.id}`
      }
    });
    expect(seen.at(-1)?.context.resourceId).toBeUndefined();

    await invoker('browser.tabs', {}, run);
    expect(seen.at(-1)?.context.resourceId).toBe('res-9');

    await invoker('browser.close', { reason: 'done' }, run);
    await expect(invoker('browser.tabs', {}, run)).rejects.toThrow(/browser_resource_required/);
  });

  it('refuses a run with no execution principal (fail closed)', async () => {
    const invoker = createBrowserToolInvoker({
      invoke: async () => ({}),
      activeResources: new ActiveBrowserResources(),
      directory: directoryOf([])
    });
    await expect(invoker('browser.open', {}, runRecord({}))).rejects.toThrow(
      /browser_run_principal_required/
    );
  });

  it('records browser.files deliveries keyed by the dispatch call id; index failure never fails the call', async () => {
    const active = new ActiveBrowserResources();
    const recorded: Array<{
      callId: string;
      resourceId: string;
      ownerSubjectId: string;
      files: Array<{ attachmentId: string; filename: string; byteSize: number }>;
    }> = [];
    let failRecording = false;
    const invoke: ToolInvoke = async (id) => {
      if (id === 'browser.open')
        return { opened: true, resourceId: 'res-1', navigation: null, observation: null };
      if (id === 'browser.files')
        return {
          files: [],
          deliveries: [
            { outcome: 'delivered', attachmentId: 'att-1', filename: 'a.pdf', byteSize: 10 },
            { outcome: 'refused', reason: 'denied' },
            { outcome: 'delivered', attachmentId: 42, filename: 'shape-invalid', byteSize: 1 }
          ]
        };
      return { ok: true };
    };
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-9']),
      recordDeliveries: async (input) => {
        if (failRecording) throw new Error('index down');
        recorded.push(input);
      }
    });
    const run = runRecord({ principal: principalOf('user-9') });
    await invoker('browser.open', {}, run);

    // Delivered-only entries, defensively typed: the refused and shape-invalid
    // rows never reach the index. Keyed by the LEDGER call id (= deliveryId).
    const result = await invoker('browser.files', {}, run, undefined, { callId: 'call-77' });
    expect((result as { deliveries: unknown[] }).deliveries).toHaveLength(3);
    expect(recorded).toEqual([
      {
        callId: 'call-77',
        resourceId: 'res-1',
        ownerSubjectId: 'acct-user-9',
        files: [{ attachmentId: 'att-1', filename: 'a.pdf', byteSize: 10 }]
      }
    ]);

    // No dispatch context (non-native callers) → nothing recorded, call fine.
    await invoker('browser.files', {}, run);
    expect(recorded).toHaveLength(1);

    // An index write failure is best-effort: the files are already in the
    // tool result and receipt — a delivered download must not report failure.
    failRecording = true;
    const resilient = await invoker('browser.files', {}, run, undefined, { callId: 'call-78' });
    expect((resilient as { deliveries: unknown[] }).deliveries).toHaveLength(3);
    expect(recorded).toHaveLength(1);
  });

  it('session runs share the pointer across turns; other scopes stay isolated (A03/A04)', async () => {
    const active = new ActiveBrowserResources();
    const seen: string[] = [];
    const invoke: ToolInvoke = async (id, _args, context) => {
      if (id === 'browser.open') {
        const resourceId = `res-${seen.length + 1}`;
        seen.push(resourceId);
        return { opened: true, resourceId, navigation: null, observation: null };
      }
      if (context.resourceId) seen.push(context.resourceId);
      return { ok: true };
    };
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-1', 'user-2', 'user-3'])
    });
    const sessionOf = (sessionId: string) =>
      ({
        sessionId,
        policyRevision: 1,
        digest: 'd',
        sourceInputSeq: 1,
        sections: []
      }) as NonNullable<RunRecord['input']['sessionContext']>;
    const turn1 = runRecord({ principal: principalOf('user-1'), sessionContext: sessionOf('s1') });
    const turn2 = runRecord({ principal: principalOf('user-1'), sessionContext: sessionOf('s1') });
    const otherSession = runRecord({
      principal: principalOf('user-2'),
      sessionContext: sessionOf('s2')
    });
    const sessionless = runRecord({ principal: principalOf('user-3') });

    await invoker('browser.open', {}, turn1);
    // Turn 2 (a DIFFERENT run in the same session) routes to turn 1's
    // resource — cross-turn continuity without re-opening (ADR-03).
    await invoker('browser.observe', {}, turn2);
    expect(seen.at(-1)).toBe('res-1');

    // Neither another session nor a session-less run sees that pointer.
    await expect(invoker('browser.observe', {}, otherSession)).rejects.toThrow(
      /browser_resource_required/
    );
    await expect(invoker('browser.observe', {}, sessionless)).rejects.toThrow(
      /browser_resource_required/
    );

    // Close from turn 2 clears the pointer for the WHOLE session scope.
    await invoker('browser.close', {}, turn2);
    await expect(invoker('browser.observe', {}, turn1)).rejects.toThrow(
      /browser_resource_required/
    );
  });

  it('records the explicit session ↔ resource association at browser.open; session-less runs never do (④-2)', async () => {
    const active = new ActiveBrowserResources();
    const recorded: Array<{ sessionId: string; resourceId: string; ownerSubjectId: string }> = [];
    let failRecording = false;
    let opened = 0;
    const invoke: ToolInvoke = async (id) => {
      if (id === 'browser.open') {
        opened += 1;
        return { opened: true, resourceId: `res-${opened}`, navigation: null, observation: null };
      }
      return { ok: true };
    };
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-1', 'user-2']),
      recordSessionResource: async (input) => {
        if (failRecording) throw new Error('index down');
        recorded.push(input);
      }
    });
    const sessionOf = (sessionId: string) =>
      ({
        sessionId,
        policyRevision: 1,
        digest: 'd',
        sourceInputSeq: 1,
        sections: []
      }) as NonNullable<RunRecord['input']['sessionContext']>;
    const sessionRun = runRecord({
      principal: principalOf('user-1'),
      sessionContext: sessionOf('s1')
    });
    const sessionless = runRecord({ principal: principalOf('user-2') });

    // A session open records the durable link with the authoritative account.
    await invoker('browser.open', {}, sessionRun);
    expect(recorded).toEqual([
      { sessionId: 's1', resourceId: 'res-1', ownerSubjectId: 'acct-user-1' }
    ]);

    // A re-open (new resource) records the new link — both stay queryable.
    await invoker('browser.open', {}, sessionRun);
    expect(recorded.at(-1)).toEqual({
      sessionId: 's1',
      resourceId: 'res-2',
      ownerSubjectId: 'acct-user-1'
    });

    // Session-less runs keep per-run identity: never associated.
    await invoker('browser.open', {}, sessionless);
    expect(recorded).toHaveLength(2);

    // Best-effort after the primary result: an index failure must not turn an
    // already-open browser into a reported tool failure (same rule as
    // recordDeliveries).
    failRecording = true;
    const resilient = await invoker('browser.open', {}, sessionRun);
    expect((resilient as { opened: boolean }).opened).toBe(true);
    expect(recorded).toHaveLength(2);
  });
});
