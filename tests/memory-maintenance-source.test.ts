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
import { memoryTools } from '@keeco/plugins/memory';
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
    ledger,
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

async function writableProject() {
  const w = await world(false, true);
  const request = { ...w.resourceRequest, runId: w.origin.id };
  const principal = { ...w.request.principal, source: 'http-session' as const };
  const run = (changes: Partial<typeof w.request.principal> = {}) => ({
    ...w.origin,
    idempotencyKey: 'memory-policy',
    status: 'running' as const,
    input: { ...w.origin.input, principal: { ...principal, ...changes } }
  });
  const read = vi.spyOn(w.ledger, 'getRunScope').mockResolvedValue(run());
  const check = vi.spyOn(w.ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  return { w, request, run, principal, read, check, provider: w.memory.provider };
}

it('reads writable memory scopes together under the current Run authority', async () => {
  const { w, request, run, principal, read, check, provider } = await writableProject();
  const full = vi.spyOn(w.ledger, 'getRun');
  const labels: string[] = [];
  const stop = w.db.observeOperations(({ label }) => labels.push(label));
  expect((await provider.writePolicy(request)).scopes).toEqual([
    { kind: 'personal', id: w.owner.ownerId, enabled: true, document: { revision: 0, parts: 0 } },
    {
      ...w.scope,
      enabled: true,
      document: { recordId: w.recorded.materials[0]!.source.id, revision: 1, parts: 1 }
    }
  ]);
  stop();
  for (const label of ['session.memoryScope', 'project.ownership', 'project.sessionMemory'])
    expect(labels).toContain(label);
  expect(labels).not.toContain('host_owner_migration_receipts.read');
  expect(labels).not.toContain('session_events.read');
  expect(full).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(4);
  expect(check).toHaveBeenCalledTimes(4);
  expect(check).toHaveBeenCalledWith(request.runId, request.sessionId);
  expect((await provider.writePolicy(w.resourceRequest)).scopes).toEqual([]);
  read.mockResolvedValue(
    run({ delegatedBy: { subject: principal.subject, source: principal.source } })
  );
  expect((await provider.writePolicy(request)).scopes).toEqual([]);
  expect((await provider.readMaterials(request)).materials).toEqual([]);
  read.mockResolvedValue(run());
  await w.save(false, 'disabled');
  expect((await provider.writePolicy(request)).scopes[1]?.enabled).toBe(false);
  await w.memory.core.forget(w.actor, { scope: w.scope, commandId: 'forget' });
  expect((await provider.writePolicy(request)).scopes[1]?.enabled).toBe(true);
});

it('rejects stale Markdown and forget commands, retains replay receipts and allows a fresh start after erasure', async () => {
  const { w, request, principal, provider } = await writableProject();
  const { run } = await evidenceFixture();
  run.id = request.runId;
  run.tenantId = principal.tenantId;
  run.workspaceId = principal.workspaceId;
  run.input = {
    ...run.input,
    principal,
    sessionContext: { ...run.input.sessionContext!, sessionId: request.sessionId }
  };
  const [read, write] = memoryTools({ memory: () => provider, memoryCommands: () => provider });
  const snapshot = () => read!.run({}, structuredClone(run));
  const change = (text: string | null, callId = newEntityId()) =>
    write!.run(
      { scope: w.scope.kind, ...(text === null ? { forget: true } : { text }) },
      run,
      undefined,
      { callId }
    );
  const conflict = { code: 'memory_conflict' };
  await expect(change('blind')).rejects.toMatchObject(conflict);
  const create = (text: string) => write!.run({ text }, run, undefined, { callId: newEntityId() });
  const created = await Promise.allSettled([create('one'), create('two')]);
  expect(created.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(created.find((result) => result.status === 'rejected')).toMatchObject({
    reason: conflict
  });
  await snapshot();
  await w.save(true, 'concurrent', 'A');
  await expect(change('B')).rejects.toMatchObject(conflict);
  await expect(change(null)).rejects.toMatchObject(conflict);
  expect(await provider.readDocument(request, 'project')).toMatchObject({ text: 'A', revision: 2 });
  await snapshot();
  const id = newEntityId();
  await change('A + B', id);
  await w.memory.dispose();
  await w.memory.reopen();
  await expect(change('A + B', id)).resolves.toMatchObject({ replayed: true });
  await expect(change('different', id)).rejects.toMatchObject(conflict);
  await snapshot();
  await change(null);
  await expect(change('A + B')).rejects.toMatchObject(conflict);
  expect(await provider.readDocument(request, 'project')).toMatchObject({ text: '', revision: 4 });
  await snapshot();
  await change('');
  await snapshot();
  await change('fresh');
  expect(await provider.readDocument(request, 'project')).toMatchObject({
    text: 'fresh',
    revision: 6
  });
  await snapshot();
  await w.save(true, 'same-text', 'fresh');
  await expect(change('stale')).rejects.toMatchObject(conflict);
  await w.save(false, 'disabled');
  await snapshot();
  await expect(change(null)).rejects.toThrow('memory_document_disabled');
});

it('rechecks project migration on reopen, retries failures and keeps identity checks live', async () => {
  const { db, owner } = await world(false, true);
  const key = "WHERE domain='local-owner-projects' AND version=1";
  const saved = (await db.query(`SELECT checksum FROM keeco_domain_migrations ${key}`)).rows[0]!;
  await db.query(`UPDATE keeco_domain_migrations SET checksum='invalid' ${key}`);
  const reopened = await openSqliteProjects(db);
  await expect(reopened.ownership(owner)).rejects.toMatchObject({
    code: 'sqlite_migration_checksum_mismatch'
  });
  await db.query(`UPDATE keeco_domain_migrations SET checksum=? ${key}`, [
    String(saved['checksum'])
  ]);
  const labels: string[] = [];
  const stop = db.observeOperations(({ label }) => labels.push(label));
  const owners = await Promise.all([reopened.ownership(owner), reopened.ownership(owner)]);
  await db.query("UPDATE identity_users SET status='suspended' WHERE id=?", [owner.userId]);
  expect(await reopened.ownership(owner)).toBeNull();
  stop();
  for (const current of owners) expect(current).toMatchObject({ id: owner.ownerId });
  expect(
    labels.filter((label) => label === 'host_owner_migration_receipts.read').length
  ).toBeLessThanOrEqual(1);
  expect(labels.filter((label) => label === 'project.ownership')).toHaveLength(3);
});

it('keeps the linked project inside the same visible catalog window as the editor', async () => {
  const w = await world(false, true);
  const project = w.project!;
  const later = new Date(Date.parse(project.updatedAt) + 1).toISOString();
  await w.db.transaction(
    Array.from({ length: 200 }, (_, i) => ({
      sql: `INSERT INTO projects(id,tenant_id,owner_id,owner_user_id,name,description,lifecycle,revision,created_at,updated_at)
            SELECT ?,tenant_id,owner_id,owner_user_id,?,'','archived',2,?,? FROM projects WHERE id=?`,
      params: [newEntityId(), 'Archived ' + i, later, later, project.id]
    }))
  );
  expect((await w.projects.list(w.owner)).projects.some((p) => p.id === project.id)).toBe(false);
  expect((await w.memory.provider.readMaterials(w.resourceRequest)).materials).toEqual([]);
  await expect(
    w.projects.sessionMemoryProject({ ...w.owner, ownerId: newEntityId() }, w.request.sessionId)
  ).rejects.toMatchObject({ code: 'project_denied' });
});

it('uses legacy reads only when the store does not implement the scoped reads', async () => {
  const w = await world(false, true);
  const read = () => w.memory.provider.readMaterials(w.resourceRequest);
  const session = vi.spyOn(w.store, 'getSession');
  const list = vi.spyOn(w.projects, 'list');
  vi.spyOn(w.store, 'getSessionAudience').mockResolvedValueOnce(null);
  await expect(read()).rejects.toMatchObject({ code: 'memory_denied' });
  vi.spyOn(w.projects, 'sessionMemoryProject').mockResolvedValue(null);
  expect((await read()).materials).toEqual([]);
  expect(session).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
  Object.defineProperty(w.store, 'getSessionAudience', { value: undefined, configurable: true });
  Object.defineProperty(w.projects, 'sessionMemoryProject', {
    value: undefined,
    configurable: true
  });
  expect(await read()).toEqual(w.recorded);
  expect(session).toHaveBeenCalled();
  expect(list).toHaveBeenCalled();
});

it('denies revoked access during policy reads, after document reads and before writes', async () => {
  const { w, request, run, read, check, provider } = await writableProject();
  const revoked = {
    ok: false,
    reason: 'session_authorization_revoked',
    message: 'revoked'
  } as const;
  const currentMany = w.memory.core.currentMany.bind(w.memory.core);
  vi.spyOn(w.memory.core, 'currentMany').mockImplementationOnce(async (...args) => {
    check.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(revoked);
    return currentMany(...args);
  });
  await expect(provider.writePolicy(request)).rejects.toMatchObject({ code: 'memory_denied' });

  const document = w.memory.core.document.bind(w.memory.core);
  vi.spyOn(w.memory.core, 'document').mockImplementationOnce(async (...args) => {
    const result = await document(...args);
    check.mockResolvedValueOnce(revoked);
    return result;
  });
  await expect(provider.readDocument(request, 'project')).rejects.toMatchObject({
    code: 'memory_denied'
  });
  const save = w.memory.core.saveDocument.bind(w.memory.core);
  vi.spyOn(w.memory.core, 'saveDocument').mockImplementationOnce(async (...args) => {
    read.mockResolvedValueOnce(
      run({
        accountAuthentication: {
          kind: 'account-session',
          accountId: newEntityId(),
          sessionId: newEntityId()
        }
      })
    );
    return save(...args);
  });
  await expect(
    provider.command(request, { scope: 'project', text: 'invalid', forget: false }, 'revoked')
  ).rejects.toMatchObject({ code: 'memory_denied' });
  expect((await provider.readDocument(request, 'project')).text).toBe('Original private memory');
});

it('rejects a write when the private audience changes during the final project lookup', async () => {
  const { w, request, provider } = await writableProject();
  const save = w.memory.core.saveDocument.bind(w.memory.core);
  const lookup = w.projects.sessionMemoryProject.bind(w.projects);
  let checks = 0;
  vi.spyOn(w.memory.core, 'saveDocument').mockImplementationOnce((...args) => {
    vi.spyOn(w.projects, 'sessionMemoryProject').mockImplementation(async (...input) => {
      const project = await lookup(...input);
      if (++checks === 2)
        await w.store.addMembership({
          tenantId: w.owner.tenantId,
          sessionId: request.sessionId,
          principalType: 'human',
          principalId: newEntityId(),
          role: 'viewer',
          historyGrant: true,
          now: new Date()
        });
      return project;
    });
    return save(...args);
  });
  await expect(
    provider.command(request, { scope: 'project', text: 'invalid', forget: false }, 'drift')
  ).rejects.toMatchObject({ code: 'memory_denied' });
  expect(checks).toBe(2);
  expect((await w.memory.core.document(w.actor, w.scope)).memory.text).toBe(
    'Original private memory'
  );
});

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
