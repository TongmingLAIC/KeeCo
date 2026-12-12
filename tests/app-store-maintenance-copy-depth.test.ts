// Real isolated SQLite memory/identity; Session and ledger fixtures test the
// maintenance protocol. No model calls or replacement model adapters.
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteProjects } from '@keeco/session';
import { openSqliteSessionStore } from '@keeco/plugins/sessions';
import { openLocalMemoryOwner } from '@keeco/execution-plane/memory-portable';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SessionEvidenceReader,
  type SessionMaintenanceSourceRequest,
  type SessionMaintenanceSourceAuthorizer
} from '@keeco/execution-plane';
import {
  SqliteRunStore,
  runHistorySource,
  historyContentDigest,
  sessionToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { createLocalMemoryMaintenanceAuthorizer } from '../apps/api/src/local-memory-maintenance-evidence.js';
import { withDataMaintenanceEvidence } from '../apps/api/src/local-data-history-evidence.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function world(outerData: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-maintenance-copy-depth-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanups.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const f = await evidenceFixture();
  const store = await openSqliteSessionStore(db);
  const sessionId = newEntityId(),
    runId = newEntityId();
  await store.createSession({
    sessionId,
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    ownerType: 'human',
    ownerId: owner.userId,
    title: 'Private memory history',
    now: new Date()
  });
  const principal = {
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    subject: { kind: 'user' as const, id: owner.userId },
    source: 'trusted-local' as const,
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner' as const,
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    }
  };
  const ledger = await SqliteRunStore.open(db);
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, ledger)
  );
  const projects = await openSqliteProjects(db);
  const memory = await openLocalMemoryOwner({
    openStore: (authority) => openSqliteCoreMemory(db, authority),
    runs: ledger,
    sessions: store,
    permissions,
    projects,
    actor: async () => owner
  });
  cleanups.push(() => memory.dispose());
  await memory.core.saveDocument(
    { user: { tenantId: owner.tenantId, id: owner.userId } },
    {
      scope: { kind: 'personal', id: owner.ownerId },
      commandId: 'original',
      memory: { text: 'Original private memory' },
      enabled: true,
      private: true
    }
  );
  const resourceRequest = { tenantId: owner.tenantId, userId: owner.userId, sessionId };
  const recorded = await memory.provider.readMaterials(resourceRequest);
  expect(recorded.materials).toHaveLength(1);
  const value = { text: JSON.stringify(recorded) };
  const receipt: RunToolEvidence = {
    callId: 'memory-source',
    tool: 'memory.read',
    arguments: { content: '{}', encoding: 'recorded-json' },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const trace = {
    runId,
    callId: receipt.callId,
    tool: receipt.tool,
    outcome: 'succeeded',
    result: value,
    invocation: { id: receipt.callId, name: receipt.tool, arguments: '{}' }
  };
  const section = {
    role: 'notice' as const,
    inputId: null,
    text: JSON.stringify({ traceReference: `call:${receipt.callId}`, trace })
  };
  const origin = runHistorySource({
    ...f.run,
    id: runId,
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    input: {
      ...f.run.input,
      principal,
      sessionContext: { ...f.run.input.sessionContext!, sessionId, sections: [section] }
    },
    binding: {
      ...f.run.binding!,
      principal,
      tools: [{ ...f.run.binding!.tools[0]!, capability: 'memory.read' }]
    }
  });
  const receipts = new Map([[receipt.callId, receipt]]),
    traces = new Map<string, unknown>([[receipt.callId, trace]]);
  const fold = async (call: RunToolEvidence) =>
    store.foldItemEvent({ tenantId: owner.tenantId }, sessionId, {
      ...f.fold,
      itemId: `call:${call.callId}`,
      payload: { kind: 'tool', runId, callId: call.callId, tool: call.tool, sourceInputSeq: 1 }
    });
  await fold(receipt);
  const runs = {
    getHistorySource: vi.fn(async (id: string) => (id === runId ? structuredClone(origin) : null)),
    readToolEvidence: vi.fn(async (id: string, callId: string) =>
      id === runId ? structuredClone(receipts.get(callId) ?? null) : null
    )
  };
  let active = true;
  let fallback: SessionMaintenanceSourceAuthorizer = async (_request, entries) =>
    entries.map(() => 'unsupported');
  const authorize = createLocalMemoryMaintenanceAuthorizer({
    db,
    runs,
    reader: () => reader,
    memory: () => (active ? memory.provider : null),
    owner: async () => owner,
    fallback: (...args) => fallback(...args)
  });
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store,
    messages: {
      createContextReader: () => ({
        getCall: async (id: string, callId: string) =>
          id === runId ? structuredClone(traces.get(callId) ?? null) : null,
        getMessage: async () => null
      })
    },
    authorizeMaintenanceSources: outerData
      ? withDataMaintenanceEvidence(
          authorize,
          async () => {
            throw new Error('unexpected_data_source');
          },
          { runs, reader: () => reader }
        )
      : authorize,
    authorizeSources: async () => {
      throw new Error('maintenance_must_not_borrow_run');
    }
  });
  const request: SessionMaintenanceSourceRequest = {
    purpose: 'session-compaction',
    principal,
    sessionId,
    audience: 'members',
    snapshotDigest: 'original',
    sections: [section]
  };
  return {
    memory,
    request,
    origin,
    receipts,
    traces,
    fold,
    reader,
    runs,
    setActive(value: boolean) {
      active = value;
    },
    setFallback(value: SessionMaintenanceSourceAuthorizer) {
      fallback = value;
    },
    read: (signal?: AbortSignal) => reader.validateMaintenance(request, signal)
  };
}

// Ledger ports above deliberately remain protocol fixtures; the leaf uses the
// original SQLite memory owner. Count calls without substituting authorization.
async function appendSessionCopy(w: Awaited<ReturnType<typeof world>>, index: number) {
  const source = sessionToolEvidence(w.request.sections)[0]!;
  w.origin.input.sessionContext!.sections = [
    ...w.origin.input.sessionContext!.sections,
    ...w.request.sections.filter(
      (section) => !w.origin.input.sessionContext!.sections.some((old) => old.text === section.text)
    )
  ];
  const parameters = {
    reference: source.reference,
    digest: source.digest,
    part: 'receipt',
    offset: 1,
    maxCharacters: 12
  };
  const value = {
    reference: source.reference,
    digest: source.digest,
    part: 'receipt',
    contentDigest: historyContentDigest(source.content),
    offsetUnit: 'utf16-code-units',
    offset: 1,
    content: source.content.slice(1, 13),
    totalCharacters: source.content.length,
    nextOffset: 13 < source.content.length ? 13 : null
  };
  const copy: RunToolEvidence = {
    callId: `copy-${index}`,
    tool: 'session.evidence.read',
    arguments: { content: JSON.stringify(parameters), encoding: 'recorded-json' },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const trace = {
    runId: w.origin.id,
    callId: copy.callId,
    tool: copy.tool,
    outcome: 'succeeded',
    result: value,
    invocation: { id: copy.callId, name: copy.tool, arguments: copy.arguments!.content }
  };
  w.receipts.set(copy.callId, copy);
  w.traces.set(copy.callId, trace);
  await w.fold(copy);
  w.request.sections = [
    {
      role: 'notice',
      inputId: null,
      text: JSON.stringify({ traceReference: `call:${copy.callId}`, trace })
    }
  ];
}

it.each([false, true].flatMap((outerData) => [1, 4, 7].map((depth) => ({ outerData, depth }))))(
  'bounds original-owner authorization at depth $depth (Data router=$outerData)',
  async ({ outerData, depth }) => {
    const w = await world(outerData);
    for (let index = 0; index < depth; index++) await appendSessionCopy(w, index);
    const authorize = vi.spyOn(w.memory.provider, 'authorizeHistory');
    const trace = vi.spyOn(w.reader, 'readMaintenanceDependency');
    w.runs.getHistorySource.mockClear();
    w.runs.readToolEvidence.mockClear();
    const started = performance.now();
    await w.read();
    const measured = {
      outerData,
      depth,
      authorizationCalls: authorize.mock.calls.length,
      dependencyReads: trace.mock.calls.length,
      originReads: w.runs.getHistorySource.mock.calls.length,
      receiptReads: w.runs.readToolEvidence.mock.calls.length,
      elapsedMs: Math.round(performance.now() - started)
    };
    process.stdout.write(JSON.stringify(measured) + '\n');
    expect(trace.mock.calls.length, JSON.stringify(measured)).toBeLessThanOrEqual(depth);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize.mock.calls.every(([request]) => request.runId === undefined)).toBe(true);
  }
);

it.each([false, true])(
  'retains deep runtime revocation and recovery (Data router=%s)',
  async (outerData) => {
    const w = await world(outerData);
    for (let index = 0; index < 7; index++) await appendSessionCopy(w, index);
    const original = structuredClone([...w.receipts]);
    await w.read();
    w.setActive(false);
    await expect(w.read()).rejects.toThrow('memory_maintenance_owner_unavailable');
    w.setActive(true);
    await w.read();
    expect([...w.receipts]).toEqual(original);
  }
);

it.each([8, 9])('retains the original copy depth boundary at %i', async (depth) => {
  const w = await world(true);
  for (let index = 0; index < depth; index++) await appendSessionCopy(w, index);
  if (depth === 8) await w.read();
  else await expect(w.read()).rejects.toThrow('memory_lineage_depth_exceeded');
});

it.each(['cancel', 'receipt'] as const)('retains deep-copy %s checks', async (change) => {
  const w = await world(true),
    controller = new AbortController();
  for (let index = 0; index < 7; index++) await appendSessionCopy(w, index);
  const original = w.memory.provider.authorizeHistory!.bind(w.memory.provider);
  vi.spyOn(w.memory.provider, 'authorizeHistory').mockImplementation(async (...args) => {
    const allowed = await original(...args);
    if (change === 'cancel') controller.abort(new Error('depth_cancelled'));
    else {
      const copy = w.receipts.get('copy-6')!;
      w.receipts.set(copy.callId, { ...copy, result: { content: '{}', encoding: 'stored-json' } });
    }
    return allowed;
  });
  await expect(w.read(controller.signal)).rejects.toThrow(
    change === 'cancel' ? 'depth_cancelled' : 'memory_lineage_changed'
  );
});

it.each([false, true])(
  'retains a deep-copy tail check after another source (Data router=%s)',
  async (outerData) => {
    const w = await world(outerData);
    for (let index = 0; index < 4; index++) await appendSessionCopy(w, index);
    const later: RunToolEvidence = {
      callId: 'later',
      tool: 'office.use',
      arguments: { content: '{}', encoding: 'recorded-json' },
      result: { content: '{}', encoding: 'stored-json' }
    };
    const trace = {
      runId: w.origin.id,
      callId: later.callId,
      tool: later.tool,
      outcome: 'succeeded',
      result: {},
      invocation: { id: later.callId, name: later.tool, arguments: '{}' }
    };
    w.receipts.set(later.callId, later);
    w.traces.set(later.callId, trace);
    await w.fold(later);
    w.request.sections = [
      ...w.request.sections,
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({ traceReference: `call:${later.callId}`, trace })
      }
    ];
    const revoke = vi.fn<SessionMaintenanceSourceAuthorizer>(async (_request, entries) => {
      expect(entries.every((entry) => entry.tool === 'office.use')).toBe(true);
      w.setActive(false);
      return entries.map(() => true);
    });
    w.setFallback(revoke);
    await expect(w.read()).rejects.toThrow('memory_maintenance_owner_unavailable');
    expect(revoke).toHaveBeenCalledOnce();
  }
);
