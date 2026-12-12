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

async function world(outerData = false, projectMemory = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-memory-maintenance-'));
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
  let currentOwner = owner;
  const projects = await openSqliteProjects(db);
  const project = projectMemory
    ? await projects.create(owner, {
        commandKey: 'memory-project',
        name: 'Original memory project',
        description: ''
      })
    : null;
  const assign = async (projectId: string | null) =>
    projects.assign(
      owner,
      sessionId,
      projectId,
      (await store.getSession({ tenantId: owner.tenantId }, sessionId))!.revision
    );
  if (project) await assign(project.id);
  const memory = await openLocalMemoryOwner({
    openStore: (authority) => openSqliteCoreMemory(db, authority),
    runs: ledger,
    sessions: store,
    permissions,
    projects,
    actor: async () => currentOwner
  });
  cleanups.push(() => memory.dispose());
  const actor = { user: { tenantId: owner.tenantId, id: owner.userId } };
  const scope = project
    ? { kind: 'project' as const, id: project.id }
    : { kind: 'personal' as const, id: owner.ownerId };
  const save = (enabled: boolean, commandId: string, text = 'Original private memory') =>
    memory.core.saveDocument(actor, {
      scope,
      commandId,
      memory: { text },
      enabled,
      private: !projectMemory
    });
  await save(true, 'original');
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
    owner: async () => currentOwner,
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
    db,
    owner,
    memory,
    projects,
    project,
    assign,
    actor,
    scope,
    save,
    recorded,
    resourceRequest,
    request,
    origin,
    receipt,
    trace,
    runs,
    receipts,
    traces,
    fold,
    reader,
    store,
    setActive(value: boolean) {
      active = value;
    },
    setFallback(value: SessionMaintenanceSourceAuthorizer) {
      fallback = value;
    },
    changeOwner() {
      currentOwner = { ...owner, ownerId: newEntityId() };
    },
    read: (signal?: AbortSignal) => reader.validateMaintenance(request, signal)
  };
}

it('preserves project memory identity through unlink, archive, restore and owner reopen', async () => {
  const w = await world(false, true),
    original = structuredClone(w.receipt);
  const project = w.project!;
  await w.read();
  await w.assign(null);
  await expect(w.read()).rejects.toThrow();
  await w.assign(project.id);
  await w.read();
  const archived = await w.projects.update(w.owner, project.id, {
    name: project.name,
    description: project.description,
    lifecycle: 'archived',
    expectedRevision: project.revision
  });
  await expect(w.read()).rejects.toThrow();
  await w.projects.update(w.owner, project.id, {
    name: project.name,
    description: project.description,
    lifecycle: 'active',
    expectedRevision: archived.revision
  });
  await w.memory.dispose();
  await w.memory.reopen();
  await w.read();
  expect(w.receipts.get(w.receipt.callId)).toEqual(original);
  expect((await w.memory.provider.readMaterials(w.resourceRequest)).materials[0]!.source.id).toBe(
    w.recorded.materials[0]!.source.id
  );
});

it('keeps historical memory after update, disable and forget while current material changes', async () => {
  const w = await world();
  const history = vi.spyOn(w.memory.provider, 'authorizeHistory');
  const noRun = vi.spyOn(w.reader, 'readDependency');
  await w.read();
  await w.save(true, 'update', 'Current body');
  await w.read();
  await w.save(false, 'disable', 'Current body');
  expect((await w.memory.provider.readMaterials(w.resourceRequest)).materials).toEqual([]);
  await w.read();
  await w.memory.core.forget(w.actor, { scope: w.scope, commandId: 'forget' });
  expect((await w.memory.provider.readMaterials(w.resourceRequest)).materials).toEqual([]);
  await w.read();
  expect(history.mock.calls.every(([request]) => request.runId === undefined)).toBe(true);
  expect(noRun).not.toHaveBeenCalled();
});

it('revokes private history when the Session audience expands and restores the original receipt', async () => {
  const w = await world();
  const guest = newEntityId();
  await w.read();
  await w.store.addMembership({
    tenantId: w.owner.tenantId,
    sessionId: w.request.sessionId,
    principalType: 'human',
    principalId: guest,
    role: 'viewer',
    historyGrant: true,
    now: new Date()
  });
  await expect(w.read()).rejects.toThrow();
  await w.store.removeMembership(
    { tenantId: w.owner.tenantId },
    w.request.sessionId,
    'human',
    guest,
    new Date()
  );
  await w.read();
});

it.each(['owner', 'runtime', 'delegation'] as const)(
  'rejects current memory %s authority changes',
  async (change) => {
    const w = await world();
    await w.read();
    if (change === 'owner') w.changeOwner();
    if (change === 'runtime') w.setActive(false);
    if (change === 'delegation')
      w.request.principal = {
        ...w.request.principal,
        delegatedBy: { subject: { kind: 'user', id: newEntityId() }, source: 'trusted-local' }
      };
    await expect(w.read()).rejects.toThrow();
  }
);

it.each(['owner', 'runtime', 'request', 'receipt', 'cancel', 'audience'] as const)(
  'rejects memory %s drift during original domain authorization',
  async (change) => {
    const w = await world(),
      controller = new AbortController();
    const original = w.memory.provider.authorizeHistory!.bind(w.memory.provider);
    vi.spyOn(w.memory.provider, 'authorizeHistory').mockImplementation(async (...args) => {
      const allowed = await original(...args);
      if (change === 'owner') w.changeOwner();
      if (change === 'runtime') w.setActive(false);
      if (change === 'request') w.request.snapshotDigest = 'changed';
      if (change === 'receipt')
        w.receipts.set(w.receipt.callId, {
          ...w.receipt,
          result: { ...w.receipt.result, content: '{}' }
        });
      if (change === 'cancel') controller.abort(new Error('canceled'));
      if (change === 'audience')
        await w.store.addMembership({
          tenantId: w.owner.tenantId,
          sessionId: w.request.sessionId,
          principalType: 'human',
          principalId: newEntityId(),
          role: 'viewer',
          historyGrant: true,
          now: new Date()
        });
      return allowed;
    });
    await expect(w.read(controller.signal)).rejects.toThrow();
    expect(w.memory.provider.authorizeHistory).toHaveBeenCalled();
  }
);

it('closes detached SQLite access after the memory reader lifetime', async () => {
  const w = await world();
  await w.db.query('CREATE TABLE detached_memory (value INTEGER)');
  let release!: () => void, detached!: Promise<void>;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = w.memory.provider.authorizeHistory!.bind(w.memory.provider);
  vi.spyOn(w.memory.provider, 'authorizeHistory').mockImplementation(async (...args) => {
    detached = (async () => {
      await barrier;
      await w.db.query('INSERT INTO detached_memory VALUES (1)');
    })();
    void detached.catch(() => {});
    return original(...args);
  });
  try {
    await w.read();
  } finally {
    release();
  }
  await expect(detached).rejects.toThrow();
  expect((await w.db.query('SELECT * FROM detached_memory')).rows).toEqual([]);
});

async function copyPage(w: Awaited<ReturnType<typeof world>>, part: 'result' | 'arguments') {
  const source = w.receipt[part]!;
  const value = {
    callId: w.receipt.callId,
    tool: w.receipt.tool,
    part,
    contentDigest: historyContentDigest(source.content),
    encoding: source.encoding,
    rangeUnit: 'utf16-code-units',
    offset: 0,
    content: source.content.slice(0, 20),
    totalCharacters: source.content.length,
    nextOffset: source.content.length > 20 ? 20 : null
  };
  const copy: RunToolEvidence = {
    callId: 'memory-copy',
    tool: 'agent.result',
    arguments: {
      content: JSON.stringify({ callId: w.receipt.callId, part, offset: 0, maxCharacters: 20 }),
      encoding: 'recorded-json'
    },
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

it.each(['result', 'arguments'] as const)(
  'revalidates a memory %s copy without borrowing its Run',
  async (part) => {
    const w = await world();
    await copyPage(w, part);
    await w.read();
    w.setActive(false);
    await expect(w.read()).rejects.toThrow();
    w.setActive(true);
    await w.read();
  }
);

async function sessionCopy(w: Awaited<ReturnType<typeof world>>, nested: boolean) {
  if (nested) await copyPage(w, 'result');
  const source = sessionToolEvidence(w.request.sections)[0]!;
  w.origin.input.sessionContext!.sections = [...w.request.sections];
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
    callId: 'session-copy',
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

it.each([false, true])('revalidates Memory Session copies (nested=%s)', async (nested) => {
  const w = await world();
  await sessionCopy(w, nested);
  await w.read();
  w.setActive(false);
  await expect(w.read()).rejects.toThrow();
  w.setActive(true);
  await w.read();
});

it.each([
  [false, false, 'audience'],
  [false, true, 'audience'],
  [true, false, 'audience'],
  [true, true, 'audience'],
  [false, false, 'runtime'],
  [false, true, 'runtime'],
  [true, false, 'runtime'],
  [true, true, 'runtime']
] as const)(
  'rejects Memory copy changes in a later fallback (Data router=%s, nested=%s, changed=%s)',
  async (outerData, nested, change) => {
    const w = await world(outerData);
    if (nested) await sessionCopy(w, true);
    else await copyPage(w, 'result');
    const later: RunToolEvidence = {
      callId: 'later-source',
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
    // Domain callback fixture changes the real Session during the later source await.
    const changed = vi.fn<SessionMaintenanceSourceAuthorizer>(async (_request, entries) => {
      expect(entries.every((entry) => entry.tool === 'office.use')).toBe(true);
      if (change === 'runtime') w.setActive(false);
      else
        await w.store.addMembership({
          tenantId: w.owner.tenantId,
          sessionId: w.request.sessionId,
          principalType: 'human',
          principalId: newEntityId(),
          role: 'viewer',
          historyGrant: true,
          now: new Date()
        });
      return entries.map(() => true);
    });
    w.setFallback(changed);
    await expect(w.read()).rejects.toThrow();
    expect(changed).toHaveBeenCalled();
  }
);

it.each([false, true])(
  'rejects copied project memory after a later source unlinks the Session (Data router=%s)',
  async (outerData) => {
    const w = await world(outerData, true);
    await sessionCopy(w, true);
    const later: RunToolEvidence = {
      callId: 'project-later',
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
    w.setFallback(async (_request, entries) => {
      await w.assign(null);
      return entries.map(() => true);
    });
    await expect(w.read()).rejects.toThrow();
    expect(await w.projects.sessionProjects(w.owner, [w.request.sessionId])).toEqual({});
  }
);
