// Actual isolated SQLite, attachment bytes and Data host consumption. The
// application/declaration admission callbacks test the domain protocol only;
// complete App Store declaration integration and models are separate acceptance.
import Fastify from 'fastify';
import { createLocalDataHistoryRefresh } from '../apps/api/src/local-data-history-refresh.js';
import type { SessionHistoryRefresh } from '@keeco/execution-plane';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DataChatTool, VersionRef } from '@keeco/plugins/data';
import { SqliteProjects, SqliteSessionStore } from '@keeco/plugins/sessions';
import { unavailableSessionRunPorts } from '@keeco/plugins/composition';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { LocalCodeFiles } from '../packages/plugins/dist/modules/project-files/local-files.js';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteDocumentStore } from '@keeco/document';
import { ArtifactService, FsBlobStore, SqliteArtifactMetaStore } from '@keeco/artifacts';
import {
  SqliteRunStore,
  sessionToolEvidence,
  type ExecutionPrincipal,
  type RunRecord,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { InMemorySessionStore, createMemorySessionCore } from '@keeco/session';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  DocumentHostAttachments,
  SessionEvidenceReader,
  assertSessionEvidenceSourceScope,
  assertSessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest,
  type SessionMaintenanceSourceAuthorizer,
  type SessionEvidenceOptions
} from '@keeco/execution-plane';
import { mountLocalDataChat } from '../apps/api/src/local-data-chat.js';
import { dataPluginEntry, type DataPluginBinding } from '@keeco/plugins/data/host/plugin-binding';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import {
  withDataMaintenanceEvidence,
  withDataHistoryEvidence
} from '../apps/api/src/local-data-history-evidence.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
async function world(
  mode: 'attachment' | 'metadata' | 'project' = 'attachment',
  maintenance = false,
  routed = false
) {
  const tool: DataChatTool = mode === 'metadata' ? 'data.collection.list' : 'data.read';
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-data-history-consumer-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = join(root, 'data');
  await mkdir(dataDirectory);
  const db = await SqliteDatabase.open(join(dataDirectory, 'data.sqlite'));
  cleanups.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  await db.query('CREATE TABLE history_policy (kind TEXT PRIMARY KEY, enabled INTEGER)');
  for (const kind of ['application', 'data', 'documents'])
    await db.query('INSERT INTO history_policy VALUES (?,1)', [kind]);
  const guard = <T>(kind: string, task: () => Promise<T>) =>
    db.withReadConsumerGuard(() =>
      db.withCommitGuard(
        [
          {
            sql: 'SELECT 1 FROM history_policy WHERE kind=? AND enabled=1',
            params: [kind],
            expectRows: 1
          }
        ],
        task
      )
    );
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  const meta = new SqliteArtifactMetaStore(db);
  await meta.initialize();
  const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, 'attachments')));
  const attachments = new DocumentHostAttachments(artifacts, meta);
  const file = await artifacts.put({
    tenantId: owner.tenantId,
    createdBy: owner.userId,
    name: 'source.txt',
    mediaType: 'text/plain',
    content: (async function* () {
      yield Buffer.from('Original historical bytes');
    })()
  });
  let source: VersionRef = {
    resource: { kind: 'keeco' as const, owner: 'artifact', entityId: file.record.id },
    revision: file.record.digest!,
    digest: file.record.digest!,
    readMode: 'immutable' as const
  };
  let project: { files: LocalCodeFiles; id: string } | undefined;
  if (mode === 'project') {
    const directory = join(root, 'repository');
    await mkdir(directory);
    await writeFile(join(directory, 'original.txt'), 'Original historical bytes');
    const sessionStore = new SqliteSessionStore(db, unavailableSessionRunPorts().binding);
    await sessionStore.initialize();
    const projects = await SqliteProjects.open(db);
    const folders = new LocalProjectFolders(projects, dataDirectory, async () => directory);
    cleanups.push(async () => folders.dispose());
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    const selected = await folders.choose(actor);
    const created = await folders.create(
      actor,
      {
        commandKey: 'original-project',
        name: 'Original project',
        description: ''
      },
      selected!.token
    );
    const files = new LocalCodeFiles(db, folders);
    cleanups.push(async () => files.dispose());
    await files.initialize();
    const original = await files.readBytes(actor, created.id, 'original.txt');
    project = { files, id: created.id };
    source = {
      resource: { kind: 'keeco', owner: 'project-file', entityId: original.fileId },
      revision: String(original.file.version),
      digest: `sha256:${original.file.digest}`,
      readMode: 'conditional'
    };
  }
  const binding: DataPluginBinding = {
    installationId: newEntityId(),
    packageKey: '@keeco/plugins/data' as const,
    componentId: 'host' as const,
    packageId: newEntityId(),
    packageDigest: `sha256:${'a'.repeat(64)}`,
    resourceId: newEntityId(),
    controlVersion: 1
  };
  const laterBinding = {
    ...binding,
    packageId: newEntityId(),
    packageDigest: `sha256:${'b'.repeat(64)}`
  };
  const authority = await (
    await SqliteAuthorityCeilingSource.open(db)
  ).ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: 'personal'
  });
  if (!authority.ok || !authority.facts.localOwnerAuthentication)
    throw new Error('test_local_owner_proof_missing');
  const principal = {
    localOwnerAuthentication: authority.facts.localOwnerAuthentication,
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    subject: { kind: 'user' as const, id: owner.userId },
    source: 'trusted-local' as const,
    delegatedBy: null
  };
  const sessionId = newEntityId(),
    sourceId = newEntityId(),
    accessId = newEntityId(),
    callId = `tool:${newEntityId()}`;
  const args = mode === 'metadata' ? {} : { generationId: newEntityId() };
  const invocation = {
    subjectId: owner.ownerId,
    operationId: sourceId,
    installationId: binding.installationId,
    releaseDigest: binding.packageDigest,
    sessionId
  };
  const attachmentValue = {
    text: 'Original historical bytes',
    version: source,
    dataSourceEvidence: {
      version: 'keeco-data-source-evidence-v1',
      coverage: 'sources',
      invocation,
      sources: [{ invocation, source }]
    }
  };
  const value =
    mode !== 'metadata'
      ? attachmentValue
      : {
          items: [],
          dataSourceEvidence: {
            version: 'keeco-data-source-evidence-v1',
            coverage: 'metadata-only',
            invocation,
            sources: []
          }
        };
  const receipt: RunToolEvidence = {
    callId,
    tool,
    arguments: { content: JSON.stringify(args), encoding: 'stored-json' },
    result: { content: JSON.stringify(value), encoding: 'stored-json' }
  };
  const trace = {
    runId: sourceId,
    callId,
    tool: receipt.tool,
    outcome: 'succeeded',
    result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] },
    invocation: { id: callId, name: receipt.tool, arguments: receipt.arguments!.content }
  };
  const itemId = `native-call:${sourceId}:${callId}`;
  const section = {
    role: 'notice' as const,
    inputId: null,
    text: JSON.stringify({ traceReference: itemId, trace })
  };
  const base = (await evidenceFixture()).run;
  const sourceRun: RunRecord = {
    ...base,
    id: sourceId,
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    status: 'succeeded',
    input: {
      ...base.input,
      principal,
      sessionContext: {
        sessionId,
        sourceInputSeq: 0,
        policyRevision: 0,
        digest: 'original',
        sections: []
      }
    },
    binding: {
      ...base.binding!,
      principal,
      pluginComposition: [dataPluginEntry(binding, [tool])],
      tools: [{ capability: tool, capabilityVersion: '1', plugin: null, operations: [tool] }]
    }
  };
  const accessRun: RunRecord = {
    ...structuredClone(sourceRun),
    id: accessId,
    status: 'running',
    binding: {
      ...sourceRun.binding!,
      pluginComposition: [dataPluginEntry(laterBinding, [tool])]
    },
    input: {
      ...sourceRun.input,
      sessionContext: { ...sourceRun.input.sessionContext!, sections: [section] }
    }
  };
  const runs = await SqliteRunStore.open(db);
  vi.spyOn(runs, 'getRun').mockImplementation(async (id) =>
    structuredClone(id === sourceId ? sourceRun : id === accessId ? accessRun : null)
  );
  vi.spyOn(runs, 'readToolEvidence').mockImplementation(async (id, call) =>
    id === sourceId && call === callId ? structuredClone(receipt) : null
  );
  vi.spyOn(runs, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, runs)
  );
  vi.spyOn(permissions, 'withApplicationPolicy').mockImplementation(
    async (userId, capability, task) => {
      expect(userId).toBe(owner.userId);
      expect(capability).toBe(tool);
      return guard('data', task);
    }
  );
  const dependencies = vi
    .spyOn(permissions, 'withApplicationCallDependencies')
    .mockImplementation(async (run, parent, task) => {
      expect(run.id).toBe(accessId);
      expect(parent.origin.kind).toBe('historical');
      if (parent.origin.kind !== 'historical') throw new Error('historical_origin_required');
      expect(parent.origin.source.runId).toBe(sourceId);
      expect(parent.origin.evidence).toEqual(receipt);
      assertSessionEvidenceSourceScope(parent.origin.sourceScope, run, parent.origin.source);
      return db.withLifecycleCommitGuard(parent.origin.sourceScope, task);
    });
  // These callbacks isolate the domain protocol; production-root tests own
  // authenticated declaration selection. Spy on the real shared entrypoints.
  const maintenanceDependencies = maintenance
    ? vi
        .spyOn(permissions, 'withApplicationMaintenanceDependencies')
        .mockImplementation(async (request, parent, task) => {
          expect(request.sessionId).toBe(sessionId);
          expect(request.principal.subject.id).toBe(owner.userId);
          expect(parent.source.runId).toBe(sourceId);
          expect(parent.evidence).toEqual(receipt);
          assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
          return db.withLifecycleCommitGuard(parent.sourceScope, task);
        })
    : undefined;
  const maintenanceProjectDependency = vi
    .spyOn(permissions, 'assertApplicationMaintenanceDependency')
    .mockImplementation(async (request, parent, capability, args) => {
      assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
      expect(capability).toBe('project.files.read');
      expect(args).toEqual({ path: 'original.txt' });
      return {
        capability,
        title: 'Original project source',
        executorKey: 'builtin:assistant',
        scope: { kind: 'resources' as const, contextIds: [owner.ownerId] },
        scopeLabel: 'Original project',
        canRemember: false
      };
    });
  if (mode === 'project' && !maintenance)
    vi.spyOn(permissions, 'assertApplicationDependency').mockImplementation(
      async (run, parent, capability, args) => {
        expect(run.id).toBe(accessId);
        if (parent.origin.kind !== 'historical') throw new Error('historical_origin_required');
        assertSessionEvidenceSourceScope(parent.origin.sourceScope, run, parent.origin.source);
        expect(capability).toBe('project.files.read');
        expect(args).toEqual({ path: 'original.txt' });
        return {
          capability,
          title: 'Original project source',
          executorKey: 'builtin:assistant',
          scope: { kind: 'resources' as const, contextIds: [owner.ownerId] },
          scopeLabel: 'Original project',
          canRemember: false
        };
      }
    );
  const application = {
    // The user's current component context, as the local authority reports it.
    context: vi.fn(async () => laterBinding),
    resolve: vi.fn(async () => laterBinding),
    resolveHistorical: vi.fn(async (_actor: unknown, candidate: DataPluginBinding) => {
      expect(candidate).toEqual(binding);
      await application.assert(_actor, candidate);
      return binding;
    }),
    resolveInvocation: async () => {
      throw new Error('canonical invocation is outside this retained-resource fixture');
    },
    assert: vi.fn(async (_actor: unknown, candidate: DataPluginBinding) => {
      expect(candidate).toEqual(binding);
      await guard('application', () => db.query('SELECT 1'));
    }),
    withCommit: async <T>(
      _actor: unknown,
      candidate: DataPluginBinding,
      task: () => Promise<T>
    ) => {
      expect(candidate).toEqual(binding);
      return guard('application', task);
    }
  };
  const app = Fastify();
  cleanups.push(() => app.close());
  const identity = vi.fn(async (id: string) =>
    id === owner.userId ? { ownerId: owner.ownerId, tenantId: owner.tenantId } : null
  );
  const host = await mountLocalDataChat({
    app,
    db,
    artifacts,
    documents,
    attachments,
    runs,
    permissions,
    workspaceId: 'personal',
    publishCapabilities: () => {},
    identity,
    gateway: async () => null,
    plugin: application,
    ...(project
      ? {
          projectFiles: {
            files: project.files,
            target: async (actor: { userId: string; tenantId: string }, session: string) => {
              expect(actor).toMatchObject({ userId: owner.userId, tenantId: owner.tenantId });
              expect(session).toBe(sessionId);
              return { projectId: project!.id };
            },
            extract: async () => {
              throw new Error('unexpected project extraction');
            }
          }
        }
      : {}),
    documentAccess: async (_actor, _operation, validate, task) =>
      guard('documents', async () => {
        await validate();
        const result = await task();
        await validate();
        return result;
      }),
    extractAttachmentText: async () => {
      throw new Error('unexpected extraction');
    }
  });
  const sessions = new InMemorySessionStore(createMemorySessionCore());
  await sessions.createSession({
    sessionId,
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    ownerType: 'human',
    ownerId: owner.userId,
    title: 'isolated',
    now: new Date()
  });
  await sessions.foldItemEvent({ tenantId: owner.tenantId }, sessionId, {
    itemId,
    kind: 'call',
    parentItemId: null,
    audience: 'members',
    throughSeq: 0,
    payload: { kind: 'tool', runId: sourceId, callId, tool: receipt.tool, sourceInputSeq: 1 },
    now: new Date()
  });
  const laterTraces = new Map<string, unknown>();
  let fallback: SessionMaintenanceSourceAuthorizer = async (_request, entries) =>
    entries.map(() => 'unsupported');
  let historyFallback: SessionEvidenceOptions['authorizeSources'] = async (_run, entries) =>
    entries.map(() => 'unsupported');
  const reader: SessionEvidenceReader = new SessionEvidenceReader({
    store: sessions,
    messages: {
      createContextReader: () => ({
        getCall: async (_runId: string, id: string) =>
          structuredClone(id === trace.callId ? trace : (laterTraces.get(id) ?? null)),
        getMessage: async () => null
      })
    },
    authorizeSources: routed
      ? withDataHistoryEvidence(
          (...args) => historyFallback(...args),
          host.authorizeHistorySources,
          { runs, reader: () => reader }
        )
      : host.authorizeHistorySources,
    authorizeMaintenanceSources: routed
      ? withDataMaintenanceEvidence(
          (...args) => fallback(...args),
          host.authorizeMaintenanceSources,
          { runs, reader: () => reader }
        )
      : host.authorizeMaintenanceSources
  });
  const entry = sessionToolEvidence([section])[0]!;
  const read = (signal?: AbortSignal) =>
    reader.readMany(accessRun, [{ reference: entry.reference, digest: entry.digest }], signal);
  const maintenanceRequest: SessionMaintenanceSourceRequest = {
    purpose: 'session-compaction',
    principal,
    sessionId,
    audience: 'members',
    snapshotDigest: 'covered-original-content',
    sections: [section]
  };
  const readMaintenance = (signal?: AbortSignal) =>
    reader.validateMaintenance(maintenanceRequest, signal);
  return {
    setFallback(value: SessionMaintenanceSourceAuthorizer) {
      fallback = value;
    },
    setHistoryFallback(value: SessionEvidenceOptions['authorizeSources']) {
      historyFallback = value;
    },
    readBatch: () =>
      reader.readMany(
        accessRun,
        sessionToolEvidence(accessRun.input.sessionContext!.sections).map(
          ({ reference, digest }) => ({ reference, digest })
        )
      ),
    async addLaterSource() {
      const id = 'later-office';
      const trace = {
        runId: sourceId,
        callId: id,
        tool: 'session.office',
        outcome: 'succeeded',
        result: {},
        invocation: { id, name: 'session.office', arguments: '{}' }
      };
      laterTraces.set(id, trace);
      const reference = `call:${id}`;
      await sessions.foldItemEvent({ tenantId: owner.tenantId }, sessionId, {
        itemId: reference,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 0,
        payload: { kind: 'tool', runId: sourceId, callId: id, tool: trace.tool, sourceInputSeq: 1 },
        now: new Date()
      });
      maintenanceRequest.sections = [
        ...maintenanceRequest.sections,
        {
          role: 'notice',
          inputId: null,
          text: JSON.stringify({ traceReference: reference, trace })
        }
      ];
      accessRun.input.sessionContext!.sections = [...maintenanceRequest.sections];
    },
    read,
    readMaintenance,
    validateMaintenance: reader.validateMaintenance.bind(reader),
    projectPath: join(root, 'repository', 'original.txt'),
    maintenanceRequest,
    maintenanceDependencies,
    maintenanceProjectDependency,
    project,
    identity,
    runs,
    entry,
    sourceRun,
    accessRun,
    application,
    dependencies,
    attachments,
    db,
    app,
    invocation,
    receipt,
    trace,
    section,
    owner
  };
}

it.each([
  ['attachment', 'data'],
  ['metadata', 'data'],
  ['attachment', 'application']
] as const)(
  'rejects direct %s after a later maintenance source revokes %s, then restores',
  async (mode, permission) => {
    const w = await world(mode, true, true);
    await w.addLaterSource();
    const original = structuredClone(w.sourceRun);
    const revoked = vi.fn<SessionMaintenanceSourceAuthorizer>(async (_request, entries) => {
      await w.db.query('UPDATE history_policy SET enabled=0 WHERE kind=?', [permission]);
      return entries.map(() => true);
    });
    w.setFallback(revoked);
    await expect(w.readMaintenance()).rejects.toThrow();
    expect(revoked).toHaveBeenCalled();
    w.setFallback(async (_request, entries) => entries.map(() => true));
    await w.db.query('UPDATE history_policy SET enabled=1 WHERE kind=?', [permission]);
    await w.readMaintenance();
    expect(w.sourceRun).toEqual(original);
  }
);

it.each([
  ['attachment', 'data'],
  ['metadata', 'data'],
  ['attachment', 'application']
] as const)(
  'rejects direct %s after a later history source revokes %s, then restores',
  async (mode, permission) => {
    const w = await world(mode, false, true);
    await w.addLaterSource();
    const original = structuredClone(w.sourceRun);
    const revoked = vi.fn<SessionEvidenceOptions['authorizeSources']>(async (_run, entries) => {
      await w.db.query('UPDATE history_policy SET enabled=0 WHERE kind=?', [permission]);
      return entries.map(() => true);
    });
    w.setHistoryFallback(revoked);
    await expect(w.readBatch()).rejects.toThrow();
    expect(revoked).toHaveBeenCalled();
    w.setHistoryFallback(async (_run, entries) => entries.map(() => true));
    await w.db.query('UPDATE history_policy SET enabled=1 WHERE kind=?', [permission]);
    expect(await w.readBatch()).toHaveLength(2);
    expect(w.sourceRun).toEqual(original);
  }
);

it('reads original attachment bytes under the old binding and current access Run', async () => {
  const w = await world();
  const read = vi.spyOn(w.attachments, 'read');
  expect(await w.read()).toEqual([w.entry]);
  expect(read).toHaveBeenCalled();
  expect(w.dependencies).toHaveBeenCalled();
  expect(w.application.resolve).not.toHaveBeenCalled();
  expect(w.sourceRun.status).toBe('succeeded');
});

it.each(['attachment', 'metadata'] as const)(
  'keeps original %s authority and revocation across an automation continuation',
  async (mode) => {
    const w = await world(mode);
    const principal: ExecutionPrincipal = {
      ...w.sourceRun.input.principal!,
      localOwnerAuthentication: {
        kind: 'local-owner',
        ownerId: w.owner.ownerId,
        deviceId: w.owner.deviceId,
        proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date(0).toISOString() }
      }
    };
    w.sourceRun.input.principal = principal;
    w.sourceRun.binding = { ...w.sourceRun.binding!, principal };
    const automation: ExecutionPrincipal = { ...principal, source: 'automation' };
    w.accessRun.input.principal = automation;
    w.accessRun.binding = { ...w.accessRun.binding!, principal: automation };
    const original = structuredClone(w.sourceRun);
    const read = vi.spyOn(w.attachments, 'read');
    expect(await w.read()).toEqual([w.entry]);
    if (mode === 'attachment') expect(read).toHaveBeenCalled();
    expect(w.dependencies).toHaveBeenCalled();
    await w.db.query("UPDATE history_policy SET enabled=0 WHERE kind='data'");
    await expect(w.read()).rejects.toThrow();
    await w.db.query("UPDATE history_policy SET enabled=1 WHERE kind='data'");
    expect(await w.read()).toEqual([w.entry]);
    expect(w.sourceRun).toEqual(original);
    expect(w.application.resolve).not.toHaveBeenCalled();
  }
);

it.each(['application', 'data'])(
  'rejects revoked %s access and recovers after restoration',
  async (kind) => {
    const w = await world();
    await w.db.query('UPDATE history_policy SET enabled=0 WHERE kind=?', [kind]);
    await expect(w.read()).rejects.toThrow();
    await w.db.query('UPDATE history_policy SET enabled=1 WHERE kind=?', [kind]);
    expect(await w.read()).toEqual([w.entry]);
  }
);

it.each(['source', 'access', 'cancel'])(
  'rejects %s changes during the real attachment read',
  async (kind) => {
    const w = await world();
    const controller = new AbortController();
    const read = w.attachments.read.bind(w.attachments);
    vi.spyOn(w.attachments, 'read').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (kind === 'source') Object.assign(w.sourceRun.binding!, { closureDigest: 'changed' });
      if (kind === 'access') w.accessRun.status = 'canceled';
      if (kind === 'cancel') controller.abort(new Error('reader canceled'));
      return result;
    });
    await expect(w.read(controller.signal)).rejects.toThrow();
    expect(w.attachments.read).toHaveBeenCalled();
  }
);

it('rejects the closed host before accessing original attachment bytes', async () => {
  const w = await world();
  await w.app.close();
  const read = vi.spyOn(w.attachments, 'read');
  await expect(w.read()).rejects.toThrow('data_plugin_unavailable');
  expect(read).not.toHaveBeenCalled();
});

it('does not allow a dependency denial to fall back to current binding or raw owner reads', async () => {
  const w = await world();
  w.dependencies.mockRejectedValue(new Error('original declaration revoked'));
  const read = vi.spyOn(w.attachments, 'read');
  await expect(w.read()).rejects.toThrow('original declaration revoked');
  expect(read).not.toHaveBeenCalled();
  expect(w.application.resolve).not.toHaveBeenCalled();
});

it('fences detached SQL from the initial original binding check after the reader scope closes', async () => {
  const w = await world();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached: Promise<unknown> | undefined;
  const assert = w.application.assert.getMockImplementation()!;
  w.application.assert.mockImplementationOnce(async (...args) => {
    await assert(...args);
    detached = (async () => {
      await ready;
      return w.db.query("INSERT INTO history_policy VALUES ('detached',1)");
    })();
    void detached.catch(() => {});
  });
  expect(await w.read()).toEqual([w.entry]);
  release();
  await expect(detached).rejects.toThrow();
  expect(
    (await w.db.query("SELECT * FROM history_policy WHERE kind='detached'")).rows
  ).toHaveLength(0);
});

it('checks actual attachment ownership again and permits the original owner after restoration', async () => {
  const w = await world();
  await w.db.query("UPDATE artifacts SET record=json_set(record,'$.createdBy',?)", [newEntityId()]);
  await expect(w.read()).rejects.toThrow();
  await w.db.query("UPDATE artifacts SET record=json_set(record,'$.createdBy',?)", [
    w.owner.userId
  ]);
  expect(await w.read()).toEqual([w.entry]);
});

it('requires the original declaration even for metadata-only historical content', async () => {
  const w = await world('metadata');
  const read = vi.spyOn(w.attachments, 'read');
  expect(await w.read()).toEqual([w.entry]);
  expect(w.dependencies).toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  w.dependencies.mockRejectedValue(new Error('original metadata declaration revoked'));
  await expect(w.read()).rejects.toThrow('original metadata declaration revoked');
});

it.each(['attachment', 'metadata'] as const)(
  'consumes original %s for Session maintenance without requiring an access Run',
  async (mode) => {
    const w = await world(mode, true);
    w.accessRun.status = 'canceled';
    const original = structuredClone(w.sourceRun);
    const read = vi.spyOn(w.attachments, 'read');
    await expect(w.readMaintenance()).resolves.toBeUndefined();
    expect(w.maintenanceDependencies).toHaveBeenCalled();
    expect(w.dependencies).not.toHaveBeenCalled();
    expect(w.runs.revalidateSessionRun).not.toHaveBeenCalled();
    expect(w.runs.getRun).not.toHaveBeenCalledWith(w.accessRun.id);
    if (mode === 'attachment') expect(read).toHaveBeenCalled();
    else expect(read).not.toHaveBeenCalled();
    expect(w.sourceRun).toEqual(original);
    expect(w.application.resolve).not.toHaveBeenCalled();
  }
);

it.each(['application', 'data'])(
  'refuses revoked %s during maintenance and restores the original resource',
  async (kind) => {
    const w = await world('attachment', true);
    await w.db.query('UPDATE history_policy SET enabled=0 WHERE kind=?', [kind]);
    await expect(w.readMaintenance()).rejects.toThrow();
    await w.db.query('UPDATE history_policy SET enabled=1 WHERE kind=?', [kind]);
    await expect(w.readMaintenance()).resolves.toBeUndefined();
  }
);

it.each(['source', 'request', 'cancel'])(
  'rejects maintenance %s changes during original attachment consumption',
  async (kind) => {
    const w = await world('attachment', true);
    const controller = new AbortController();
    const read = w.attachments.read.bind(w.attachments);
    vi.spyOn(w.attachments, 'read').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (kind === 'source') Object.assign(w.sourceRun.binding!, { closureDigest: 'changed' });
      if (kind === 'request') w.maintenanceRequest.snapshotDigest = 'changed';
      if (kind === 'cancel') controller.abort(new Error('maintenance canceled'));
      return result;
    });
    await expect(w.readMaintenance(controller.signal)).rejects.toThrow();
    expect(w.attachments.read).toHaveBeenCalled();
  }
);

it('requires maintenance declarations before both attachment and metadata consumption', async () => {
  for (const mode of ['attachment', 'metadata'] as const) {
    const w = await world(mode, true);
    const read = vi.spyOn(w.attachments, 'read');
    w.maintenanceDependencies!.mockRejectedValue(new Error('original declaration revoked'));
    await expect(w.readMaintenance()).rejects.toThrow('original declaration revoked');
    expect(read).not.toHaveBeenCalled();
    expect(w.dependencies).not.toHaveBeenCalled();
  }
});

it('uses precise maintenance dependencies before consuming original project file bytes', async () => {
  const w = await world('project', true);
  const read = vi.spyOn(w.project!.files, 'readBytes');
  await expect(w.readMaintenance()).resolves.toBeUndefined();
  expect(read).toHaveBeenCalled();
  expect(w.maintenanceDependencies).toHaveBeenCalled();
  expect(w.maintenanceProjectDependency).toHaveBeenCalled();
  expect(w.dependencies).not.toHaveBeenCalled();
  read.mockClear();
  const dependency = w.maintenanceProjectDependency.getMockImplementation()!;
  w.maintenanceProjectDependency.mockRejectedValue(new Error('original project path revoked'));
  await expect(w.readMaintenance()).rejects.toThrow('original project path revoked');
  expect(read).not.toHaveBeenCalled();
  w.maintenanceProjectDependency.mockImplementation(dependency);
  await expect(w.readMaintenance()).resolves.toBeUndefined();
  expect(read).toHaveBeenCalled();
});

it.each([false, true])(
  'keeps one original project dependency interval and rejects tail revocation (maintenance=%s)',
  async (maintenance) => {
    const w = await world('project', maintenance);
    let active = 0;
    let deepest = 0;
    let allowed = true;
    const interval = async <T>(task: () => Promise<T>) => {
      active++;
      deepest = Math.max(deepest, active);
      try {
        const result = await task();
        if (!allowed) throw new Error('original project dependency revoked at tail');
        return result;
      } finally {
        active--;
      }
    };
    if (maintenance) {
      const original = w.maintenanceDependencies!.getMockImplementation()!;
      w.maintenanceDependencies!.mockImplementation((request, parent, task) =>
        original(request, parent, () => interval(task))
      );
    } else {
      const original = w.dependencies.getMockImplementation()!;
      w.dependencies.mockImplementation((run, parent, task) =>
        original(run, parent, () => interval(task))
      );
    }
    const originalRead = w.project!.files.readBytes.bind(w.project!.files);
    const read = vi.spyOn(w.project!.files, 'readBytes').mockImplementation(async (...args) => {
      expect(active).toBeGreaterThan(0);
      const result = await originalRead(...args);
      allowed = false;
      return result;
    });
    const consume = () => (maintenance ? w.readMaintenance() : w.read());
    await expect(consume()).rejects.toThrow('original project dependency revoked at tail');
    expect(read).toHaveBeenCalled();
    expect(active).toBe(0);
    expect(deepest).toBe(1);
    allowed = true;
    read.mockImplementation(async (...args) => {
      expect(active).toBe(1);
      return originalRead(...args);
    });
    await consume();
    expect(active).toBe(0);
  }
);

it('ends maintenance SQL access for detached continuations of the initial binding check', async () => {
  const w = await world('attachment', true);
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached: Promise<unknown> | undefined;
  const assert = w.application.assert.getMockImplementation()!;
  w.application.assert.mockImplementationOnce(async (...args) => {
    await assert(...args);
    detached = (async () => {
      await ready;
      return w.db.query("INSERT INTO history_policy VALUES ('detached-maintenance',1)");
    })();
    void detached.catch(() => {});
  });
  await expect(w.readMaintenance()).resolves.toBeUndefined();
  release();
  await expect(detached).rejects.toThrow();
  expect(
    (await w.db.query("SELECT * FROM history_policy WHERE kind='detached-maintenance'")).rows
  ).toHaveLength(0);
});

it('rechecks original attachment ownership for maintenance after restoration', async () => {
  const w = await world('attachment', true);
  await w.db.query("UPDATE artifacts SET record=json_set(record,'$.createdBy',?)", [newEntityId()]);
  await expect(w.readMaintenance()).rejects.toThrow();
  await w.db.query("UPDATE artifacts SET record=json_set(record,'$.createdBy',?)", [
    w.owner.userId
  ]);
  await expect(w.readMaintenance()).resolves.toBeUndefined();
});

it('rejects a changed current local owner after maintenance resource IO', async () => {
  const w = await world('attachment', true);
  const read = w.attachments.read.bind(w.attachments);
  vi.spyOn(w.attachments, 'read').mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    w.identity.mockResolvedValue({ ownerId: newEntityId(), tenantId: w.owner.tenantId });
    return result;
  });
  await expect(w.readMaintenance()).rejects.toThrow('data_account_unavailable');
  expect(w.attachments.read).toHaveBeenCalled();
});

it.each(['dependency', 'application'] as const)(
  'revalidates the current maintenance owner after final %s await',
  async (kind) => {
    const w = await world('attachment', true);
    const dependency = w.maintenanceDependencies!.getMockImplementation()!;
    w.maintenanceDependencies!.mockImplementationOnce(async (...args) => {
      const result = await dependency(...args);
      const changeOwner = () =>
        w.identity.mockResolvedValue({ ownerId: newEntityId(), tenantId: w.owner.tenantId });
      if (kind === 'dependency') changeOwner();
      else {
        const assert = w.application.assert.getMockImplementation()!;
        w.application.assert.mockImplementationOnce(async (...args) => {
          await assert(...args);
          changeOwner();
        });
      }
      return result;
    });
    await expect(w.readMaintenance()).rejects.toThrow('data_account_unavailable');
  }
);

it('continues a conversation after an on-disk edit and retains subsequent fresh turns', async () => {
  const w = await world('project', true, true);
  const refresh = createLocalDataHistoryRefresh(w.validateMaintenance);
  const common = { inputId: null, sourceItemId: null, runId: null, adoptedByRequest: null };
  const request: Parameters<SessionHistoryRefresh>[0] = {
    principal: w.maintenanceRequest.principal,
    sessionId: w.maintenanceRequest.sessionId,
    previous: [],
    snapshot: {
      digest: 'snapshot',
      accounting: {
        inputs: { included: 1, droppedByBudget: 0 },
        agent: { included: 2, droppedByBudget: 0 },
        notices: 1,
        summaries: 0,
        compactedThroughSeq: 0
      },
      sections: [
        { ...common, role: 'agent', seq: 1, text: 'Earlier independent reply' },
        { ...common, ...w.section, seq: 2 },
        { ...common, role: 'agent', seq: 3, text: 'Reply quoting Original historical bytes' },
        { ...common, role: 'input', seq: 4, text: 'Write a new report' }
      ]
    }
  };
  expect((await refresh(request)).sections).toEqual(request.snapshot.sections);
  await writeFile(w.projectPath, 'New file content');
  // Losing access is never evidence that an accessible file changed version.
  w.maintenanceProjectDependency.mockRejectedValueOnce(new Error('permission denied'));
  expect((await refresh(request)).changed).toBe(false);
  const changed = await refresh(request);
  expect(changed.changed).toBe(true);
  expect(changed.sections.map((item) => item.text)).toEqual([
    'Earlier independent reply',
    'Write a new report'
  ]);
  const next = await refresh({
    ...request,
    previous: changed.ranges,
    snapshot: {
      ...request.snapshot,
      sections: [
        ...request.snapshot.sections,
        { ...common, role: 'agent', seq: 5, text: 'Reply based on the refreshed file' }
      ]
    }
  });
  expect(next.changed).toBe(false);
  expect(next.sections.map((item) => item.text)).toEqual([
    'Earlier independent reply',
    'Write a new report',
    'Reply based on the refreshed file'
  ]);
});
