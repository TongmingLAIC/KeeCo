// Real SQLite generations, owner and persisted Run. No model is configured.
// Application/project ports isolate the selector contract; full root coverage is in data-plugin-chat.
import { SqliteRunStore, buildExecutionBinding, nativeToolEvidence } from '@keeco/agent-runtime';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import type { StandardResourceContext } from '@keeco/plugin-platform';
import {
  DataPublications,
  dataChatEntry,
  dataChatSchemas,
  dataCollections,
  encodeDataArchive,
  mutateDataGraph,
  syncDataDirectory,
  textDigest,
  type DataInvocation,
  type Representation
} from '@keeco/plugins/data';
import { dataPluginEntry } from '@keeco/plugins/data/host/plugin-binding';
import {
  createDataSourceEvidence,
  dataSourceScope
} from '@keeco/plugins/data/host/source-evidence';
import { SqliteDatabase } from '@keeco/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { dataSourceDependencies } from '../apps/api/src/data-dependencies.js';
import { createDataDirectoryCallCompletion } from '../packages/plugins/dist/modules/data/host/local-data-directory-call.js';
import { openTestLocalOwner } from './helpers/local-owner.js';
import {
  openSqliteDataRepository,
  openUnifiedDataStore,
  openDataPublications
} from './helpers/local-stores.js';
import { applyDataSchema } from '@keeco/local-schema';

async function fixture(
  legacy = false,
  invalidLegacy = false,
  operations: (keyof typeof dataChatSchemas)[] = ['data.query']
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-dependencies-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owners = await openTestLocalOwner(db),
      owner = await owners.ensure();
    const authority = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!authority.ok || !authority.facts.localOwnerAuthentication)
      throw new Error('owner missing');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: authority.facts.localOwnerAuthentication
    };
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const application = {
      installationId: newEntityId(),
      packageKey: '@keeco/plugins/data' as const,
      componentId: 'host' as const,
      packageId: newEntityId(),
      packageDigest: `sha256:${'c'.repeat(64)}`,
      resourceId: newEntityId(),
      controlVersion: 1
    };
    const context: StandardResourceContext = {
      actor,
      installationId: application.installationId,
      packageId: newEntityId(),
      revisionDigest: application.packageDigest,
      controlVersion: 1,
      acquisitionKey: 'isolated',
      component: {
        id: 'data',
        kind: 'trusted-service',
        name: 'data',
        assetPaths: [],
        descriptor: {}
      },
      assets: []
    };
    const originalEntry = legacy
      ? dataChatEntry(context, operations)
      : dataPluginEntry(application, operations);
    const entry = invalidLegacy
      ? { ...originalEntry, entry: { ...originalEntry.entry, id: 'wrong-context' } }
      : originalEntry;
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: [],
      pluginComposition: [entry],
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runs = await SqliteRunStore.open(db),
      id = newEntityId(),
      sessionId = newEntityId();
    await runs.submitRun({
      runId: id,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated-selector',
      idempotencyKey: id,
      idempotencyDigest: id,
      prompt: '',
      tools: [],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'legacy',
      now: new Date(),
      sessionContext: {
        sessionId,
        policyRevision: 1,
        digest: 'isolated',
        sourceInputSeq: 1,
        sections: []
      }
    });
    const pending = (await runs.getRun(id))!;
    await runs.advanceDriver(id, pending.driverVersion, { status: 'running' }, new Date());
    const run = (await runs.getRun(id))!;
    const repository = await openSqliteDataRepository(db);
    const scope = { subjectId: owner.ownerId, sessionId };
    const projectId = newEntityId();
    const hidden = new Set<string>();
    let allowed = true;
    const assert = async () => {
      if (!allowed) throw new Error('application_revoked');
    };
    const metadata = await openSqliteArtifactMetaStore(db);
    const artifacts = new ArtifactService(metadata, new FsBlobStore(join(root, 'blobs')));
    let archiveAllowed = true;
    let archiveGrant = true;
    const deniedCapabilities = new Set<string>();
    let duringPermission: ((capability: string) => Promise<void>) | undefined;
    let archiveReads = 0;
    const archivePermissions: Pick<
      CapabilityPermissions,
      'offer' | 'allows' | 'withApplicationPolicy' | 'assertApplicationMaintenanceSourcePermission'
    > = {
      offer: async (_run, capability) => ({
        capability,
        title: capability,
        executorKey: 'builtin:assistant',
        scope: { kind: 'resources', contextIds: [owner.userId] },
        scopeLabel: 'isolated',
        canRemember: false
      }),
      allows: async (_source, offer) => {
        await duringPermission?.(offer.capability);
        return archiveAllowed && archiveGrant && !deniedCapabilities.has(offer.capability);
      },
      assertApplicationMaintenanceSourcePermission: async (_request, _scope, capability) => {
        await duringPermission?.(capability);
        if (!archiveAllowed || !archiveGrant || deniedCapabilities.has(capability))
          throw new Error('application_dependency_permission_required');
        return {
          capability,
          title: capability,
          executorKey: 'builtin:assistant',
          scope: { kind: 'resources', contextIds: [owner.userId] },
          scopeLabel: 'isolated',
          canRemember: false
        };
      },
      withApplicationPolicy: async (_source, _capability, task) => {
        if (!archiveAllowed) throw new Error('archive_permission_revoked');
        return task();
      }
    };
    const directoryLists = new Map<string, { name: string; kind: 'file' | 'directory' }[]>([
      ['', []]
    ]);
    let directoryListsRead = 0;
    if (operations.includes('data.directory.sync')) await applyDataSchema(db);
    const directoryOrigin = {
      kind: 'executing' as const,
      callId: 'tool:directory',
      attemptId: newEntityId(),
      generation: 1,
      bindingDigest: binding.closureDigest
    };
    let directoryCall: ReturnType<typeof createDataDirectoryCallCompletion> | undefined;
    const resolve = dataSourceDependencies({
      directoryAccess: {
        permissions: archivePermissions,
        executingCompletion: (candidate, capability, args, origin) =>
          directoryCall?.peek(candidate.id, capability, args, origin) ?? null
      },
      archiveAccess: {
        artifacts: {
          get: (...args) => artifacts.get(...args),
          open: (...args) => {
            archiveReads++;
            return artifacts.open(...args);
          }
        },
        permissions: archivePermissions
      },
      db,
      runs,
      owners,
      probe: async () => {},
      application: {
        resolve: async () => application,
        resolveHistorical: async (reader, original) => {
          expect(reader).toEqual(actor);
          expect(original).toEqual(application);
          await assert();
          return structuredClone(application);
        },
        resolveInvocation: async () => {
          throw new Error('canonical invocation is outside this source-selector fixture');
        },
        assert,
        withCommit: async (_actor, _binding, task) => {
          await assert();
          return task();
        }
      },
      projectFiles: {
        extract: async () => {
          throw new Error('selector must not extract');
        },
        target: async () => ({ projectId }),
        files: {
          sourcePath: async (_actor, requested, fileId) => {
            if (requested !== projectId) throw new Error('wrong project');
            if (hidden.has(fileId))
              throw Object.assign(new Error('missing'), { code: 'project_file_not_found' });
            return `${fileId}.txt`;
          },
          readBytes: async () => {
            throw new Error('selector must not read bytes');
          },
          list: async (_actor, requested, path = '') => {
            if (!operations.includes('data.directory.sync'))
              throw new Error('selector must not list files');
            if (requested !== projectId) throw new Error('wrong project');
            directoryListsRead++;
            const entries = directoryLists.get(path);
            if (!entries) throw new Error('directory missing');
            return {
              prefix: path,
              entries: entries.map((entry) => ({ ...entry, version: null, sizeBytes: null })),
              truncated: false
            };
          }
        }
      }
    });
    const add = async (
      project = true,
      selectedSession = sessionId,
      kind: Representation['kind'] = 'document'
    ) => {
      const value: Representation = {
        id: newEntityId(),
        name: 'source.txt',
        kind,
        text: '',
        columns: [],
        rows: [],
        vector: [],
        source: {
          resource: {
            kind: 'keeco',
            owner: project ? 'project-file' : 'file',
            entityId: newEntityId()
          },
          revision: '1',
          digest: textDigest(''),
          readMode: 'conditional'
        }
      };
      const sourceKey = JSON.stringify(value.source.resource);
      await repository.publish({
        scope: { ...scope, sessionId: selectedSession },
        resourceKey: sourceKey,
        expected: null,
        records: [{ sourceKey, value }]
      });
      return value;
    };
    const prepare = async (rows: Representation[], collection = false) => {
      const data = await openUnifiedDataStore(
        db,
        {
          read: async () => '',
          authorizeRead: async () => {}
        },
        {},
        { authorize: assert }
      );
      let inv: DataInvocation = {
        ...scope,
        operationId: run.id,
        installationId: application.installationId,
        releaseDigest: application.packageDigest,
        signal: new AbortController().signal
      };
      if (collection) {
        const created = (await dataCollections(db, data.authority, inv, 'data.collection.create', {
          name: 'Pinned collection'
        })) as { collectionId: string };
        inv = { ...inv, collectionId: created.collectionId };
      }
      const publications = await openDataPublications(db, data);
      const build = (await publications.call(inv, 'data.workspace.prepare', {
        generationIds: rows.map((row) => row.id)
      })) as { buildId: string } & Record<string, unknown>;
      return { buildId: build.buildId, publications, inv, data, output: build };
    };
    return {
      db,
      run,
      repository,
      scope,
      application,
      projectId,
      directoryLists,
      deniedCapabilities,
      duringPermission: (callback: (capability: string) => Promise<void>) => {
        duringPermission = callback;
      },
      directoryListsRead: () => directoryListsRead,
      hidden,
      artifacts,
      runs,
      owner,
      denyArchiveGrant: () => {
        archiveGrant = false;
      },
      archiveReads: () => archiveReads,
      denyArchive: () => {
        archiveAllowed = false;
      },
      archive: async (rows: Representation[], createdBy = owner.userId) => {
        const content = encodeDataArchive(rows);
        const saved = await artifacts.put({
          tenantId: owner.tenantId,
          createdBy,
          name: 'archive.json',
          mediaType: 'application/json',
          content: (async function* () {
            yield Buffer.from(content);
          })()
        });
        return { artifactId: saved.record.id, digest: textDigest(content) };
      },
      add,
      prepare,
      executingDirectory: (args: Record<string, unknown>) =>
        resolve.executing?.(run, 'data.directory.sync', args, directoryOrigin),
      syncDirectory: async (args: Record<string, unknown>) => {
        const { data, inv: baseInvocation } = await prepare([]);
        const controller = new AbortController();
        const inv = { ...baseInvocation, signal: controller.signal };
        directoryCall = createDataDirectoryCallCompletion(
          run.id,
          {
            capability: 'data.directory.sync',
            arguments: args,
            origin: directoryOrigin
          },
          inv.signal
        );
        const result = await syncDataDirectory(
          db,
          data,
          {
            assertInvocation: async () => assert(),
            target: async () => ({ projectId }),
            list: async (path) => ({ truncated: false, entries: directoryLists.get(path) ?? [] }),
            read: async () => {
              throw new Error('empty directory');
            }
          },
          inv,
          args
        );
        directoryCall.complete(result);
        const evidence = nativeToolEvidence({
          callId: directoryOrigin.callId,
          tool: 'data.directory.sync',
          arguments: args,
          value: {
            ...result,
            dataSourceEvidence: createDataSourceEvidence('data.directory.sync', inv, [], result)
          }
        });
        return {
          result,
          evidence,
          close: () => directoryCall!.close(),
          abort: () => controller.abort(new Error('directory_call_aborted'))
        };
      },
      recordedDirectory: (
        args: Record<string, unknown>,
        evidence: Parameters<NonNullable<typeof resolve.recorded>>[3]
      ) => resolve.recorded?.(run, 'data.directory.sync', args, evidence),
      operation: (tool: keyof typeof dataChatSchemas, args: Record<string, unknown>) =>
        resolve(run, tool, args),
      recorded: (
        tool: keyof typeof dataChatSchemas,
        args: Record<string, unknown>,
        output: Record<string, unknown>,
        invocation: DataInvocation,
        sources: Representation[]
      ) => {
        const base = { ...invocation };
        delete base.collectionId;
        return resolve.recorded?.(
          run,
          tool,
          args,
          nativeToolEvidence({
            callId: 'tool:original',
            tool,
            arguments: args,
            value: {
              ...output,
              dataSourceEvidence: {
                version: 'keeco-data-source-evidence-v1',
                coverage: 'sources',
                invocation: dataSourceScope(base),
                sources: sources.map((row) => ({
                  invocation: dataSourceScope(invocation),
                  source: row.source
                }))
              }
            }
          })
        );
      },
      pin: async (rows: Representation[], collection = false) => {
        const { publications, inv, buildId } = await prepare(rows, collection);
        await publications.call(inv, 'data.workspace.publish', { buildId });
        const read = (await publications.call(inv, 'data.read.begin', {})) as { readId: string };
        return {
          readId: read.readId,
          ...(inv.collectionId ? { collectionId: inv.collectionId } : {})
        };
      },
      resolver: resolve,
      resolve: (args: { readId?: string; collectionId?: string } = {}) =>
        resolve(run, 'data.query', { question: 'Find sources', ...args }),
      revoke: () => {
        allowed = false;
      },
      close: async () => {
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

const projectDependency = (row: Representation) => {
  if (row.source.resource.kind !== 'keeco') throw new Error('local source required');
  return {
    capability: 'workspace.files.read',
    arguments: { path: `${row.source.resource.entityId}.txt` }
  };
};

it.each(['data.build.verify', 'data.build.freeze', 'data.workspace.publish'] as const)(
  'declares exact build sources for %s across legitimate build transitions',
  async (tool) => {
    const f = await fixture(false, false, [tool]);
    try {
      const source = await f.add();
      const { buildId, publications, inv } = await f.prepare([source]);
      await f.add();
      const plan = await f.operation(tool, { buildId });
      expect(plan?.dependencies).toEqual([projectDependency(source)]);
      expect(await plan!.withRead(async () => 'prepared')).toBe('prepared');
      await publications.call(inv, 'data.build.freeze', { buildId });
      await expect(plan!.withRead(async () => 'stale')).rejects.toThrow();
      const frozen = await f.operation(tool, { buildId });
      expect(frozen?.sourceDigest).toBe(plan?.sourceDigest);
      await publications.call(inv, 'data.workspace.publish', { buildId });
      const published = await f.operation(tool, { buildId });
      expect(published?.sourceDigest).toBe(plan?.sourceDigest);
      expect(await published!.withRead(async () => 'published')).toBe('published');
      f.revoke();
      await expect(published!.withRead(async () => 'denied')).rejects.toThrow(
        'application_revoked'
      );
    } finally {
      await f.close();
    }
  }
);

it.each([
  'data.workspace.export',
  'data.workspace.rollback',
  'data.workspace.protect',
  'data.read.begin'
] as const)('declares retained revision sources for %s after live heads change', async (tool) => {
  const f = await fixture(false, false, [tool]);
  try {
    const source = await f.add();
    const { buildId, publications, inv } = await f.prepare([source], true);
    await publications.call(inv, 'data.workspace.publish', { buildId });
    const { revisionId } = await DataPublications.selectBuildSources(f.db, inv, buildId);
    const args = {
      collectionId: inv.collectionId,
      revisionId,
      ...(tool === 'data.workspace.protect' ? { protected: true } : {}),
      ...(tool === 'data.workspace.rollback'
        ? { expectedRevisionId: revisionId, expectedEpoch: 1 }
        : {})
    };
    await f.add();
    await f.db.query('DELETE FROM data_heads WHERE generation_id=?', [source.id]);
    const plan = await f.operation(tool, args);
    expect(plan?.dependencies).toEqual([projectDependency(source)]);
    expect(await plan!.withRead(async () => 'retained')).toBe('retained');
    await expect(f.operation(tool, { ...args, collectionId: undefined })).rejects.toThrow();
    await f.db.query(
      "UPDATE data_generations SET representation=json_set(representation,'$.source.revision','changed') WHERE id=?",
      [source.id]
    );
    await expect(plan!.withRead(async () => 'stale')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('declares only selected live generations and fences them independently of unrelated heads', async () => {
  const f = await fixture(false, false, ['data.read']);
  try {
    const source = await f.add();
    await f.add();
    const args = { generationId: source.id };
    const plan = await f.operation('data.read', args);
    expect(plan?.dependencies).toEqual([projectDependency(source)]);
    await f.add();
    expect((await f.operation('data.read', args))?.sourceDigest).toBe(plan?.sourceDigest);
    expect(await plan!.withRead(async () => 'selected')).toBe('selected');
    await expect(f.operation('data.read', { generationId: newEntityId() })).rejects.toThrow(
      'data_source_unavailable'
    );
    await f.db.query('DELETE FROM data_heads WHERE generation_id=?', [source.id]);
    await expect(plan!.withRead(async () => 'stale')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each(['data.read', 'data.table.rows', 'data.sql', 'data.search.semantic'] as const)(
  'declares the whole pinned reader source set for %s even when one generation is requested',
  async (tool) => {
    const f = await fixture(false, false, [tool]);
    try {
      const sources = [await f.add(), await f.add()];
      const read = await f.pin(sources);
      const args =
        tool === 'data.sql'
          ? { generationIds: [sources[0]!.id], sql: 'SELECT 1' }
          : tool === 'data.search.semantic'
            ? { generationIds: [sources[0]!.id], query: 'source' }
            : { generationId: sources[0]!.id };
      const plan = await f.operation(tool, { ...read, ...args });
      expect(plan?.dependencies).toEqual(
        sources
          .map(projectDependency)
          .sort((a, b) => a.arguments.path.localeCompare(b.arguments.path))
      );
      expect(await plan!.withRead(async () => 'reader')).toBe('reader');
      await f.db.query('DELETE FROM data_publication_readers WHERE id=?', [read.readId]);
      await expect(plan!.withRead(async () => 'closed')).rejects.toThrow();
    } finally {
      await f.close();
    }
  }
);

it('declares only the filtered source page while retaining full catalog consistency', async () => {
  const f = await fixture(false, false, ['data.sources']);
  try {
    await f.add();
    await f.add(true, f.scope.sessionId, 'table');
    const chosen = await f.add(true, f.scope.sessionId, 'table');
    await f.add(true, f.scope.sessionId, 'table');
    const plan = await f.operation('data.sources', { kind: 'table', offset: 1, limit: 1 });
    expect(plan?.dependencies).toEqual([projectDependency(chosen)]);
    expect(await plan!.withRead(async () => 'page')).toBe('page');
    await f.add();
    await expect(plan!.withRead(async () => 'catalog changed')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('allows a small source page from more than 512 catalog entries', async () => {
  const f = await fixture(false, false, ['data.sources']);
  try {
    const chosen = await f.add();
    for (let i = 0; i < 512; i++) await f.add(false);
    const plan = await f.operation('data.sources', { limit: 1 });
    expect(plan?.dependencies).toEqual([projectDependency(chosen)]);
    expect(await plan!.withRead(async () => 'page')).toBe('page');
  } finally {
    await f.close();
  }
}, 30000);

it('paginates after project visibility and rejects visibility changes during consumption', async () => {
  const f = await fixture(false, false, ['data.sources']);
  try {
    const hidden = await f.add();
    if (hidden.source.resource.kind !== 'keeco') throw new Error('local source required');
    f.hidden.add(hidden.source.resource.entityId);
    const chosen = await f.add();
    const plan = await f.operation('data.sources', { limit: 1 });
    expect(plan?.dependencies).toEqual([projectDependency(chosen)]);
    expect(await plan!.withRead(async () => 'visible page')).toBe('visible page');
    await expect(
      plan!.withRead(async () => {
        f.hidden.clear();
        return 'page shifted';
      })
    ).rejects.toThrow('application_dependency_source_changed');
  } finally {
    await f.close();
  }
});

it.each([false, true])(
  'declares prepare reads while fencing prior-head metadata (existing head=%s)',
  async (existing) => {
    const f = await fixture(false, false, ['data.workspace.prepare']);
    try {
      const previous = await f.add();
      const { buildId, publications, inv } = await f.prepare([previous]);
      if (existing) await publications.call(inv, 'data.workspace.publish', { buildId });
      const selected = await f.add();
      await f.add();
      const args = { generationIds: [selected.id] };
      const plan = await f.operation('data.workspace.prepare', args);
      const expected = [selected]
        .map(projectDependency)
        .sort((a, b) => a.arguments.path.localeCompare(b.arguments.path));
      expect(plan?.dependencies).toEqual(expected);
      expect(await plan!.withRead(async () => 'sources')).toBe('sources');
      const replacement = (await publications.call(inv, 'data.workspace.prepare', args)) as {
        buildId: string;
      };
      await publications.call(inv, 'data.workspace.publish', { buildId: replacement.buildId });
      await expect(plan!.withRead(async () => 'head changed')).rejects.toThrow();
    } finally {
      await f.close();
    }
  }
);

it.each(
  (['data.workspace.prepare', 'data.read.begin', 'data.workspace.history'] as const).flatMap(
    (tool) => [false, true].map((collection) => ({ tool, collection }))
  )
)(
  'selects the original successful $tool receipt after head changes (collection=$collection)',
  async ({ tool, collection }) => {
    const f = await fixture(false, false, [tool]);
    try {
      const original = await f.add();
      const first = await f.prepare([original], collection);
      const args = {
        ...(tool === 'data.workspace.prepare' ? { generationIds: [original.id] } : {}),
        ...(collection ? { collectionId: first.inv.collectionId } : {})
      };
      await first.publications.call(first.inv, 'data.workspace.publish', {
        buildId: first.buildId
      });
      const output =
        tool === 'data.workspace.prepare'
          ? first.output
          : ((await first.publications.call(first.inv, tool, args)) as Record<string, unknown>);
      const newer = await f.add();
      const next = (await first.publications.call(first.inv, 'data.workspace.prepare', {
        generationIds: [newer.id]
      })) as { buildId: string };
      await first.publications.call(first.inv, 'data.workspace.publish', { buildId: next.buildId });
      const plan = await f.recorded(tool, args, output, first.inv, [original]);
      expect(plan?.dependencies).toEqual([projectDependency(original)]);
      expect(await plan!.withRead(async () => 'retained')).toBe('retained');
      await expect(
        f.recorded(tool, args, output, { ...first.inv, operationId: newEntityId() }, [original])
      ).rejects.toThrow('application_dependency_source_unavailable');
      await expect(
        f.recorded(tool, args, output, { ...first.inv, collectionId: newEntityId() }, [original])
      ).rejects.toThrow('application_dependency_source_unavailable');
      if (tool === 'data.workspace.prepare') {
        for (const changed of [
          { epoch: Number(output.epoch) + 1 },
          { revisionId: newEntityId() },
          { changes: { added: [], removed: [], modified: [], unchanged: [] } }
        ])
          await expect(
            f.recorded(tool, args, { ...output, ...changed }, first.inv, [original])
          ).rejects.toThrow('data_preparation_changed');
      }
      await expect(f.recorded(tool, args, output, first.inv, [newer])).rejects.toThrow(
        'data_source_outside_revision'
      );
      if (tool === 'data.read.begin') {
        await f.db.query('DELETE FROM data_publication_readers WHERE id=?', [
          String(output.readId)
        ]);
        await expect(plan!.withRead(async () => 'closed')).rejects.toThrow();
      } else {
        f.revoke();
        await expect(plan!.withRead(async () => 'revoked')).rejects.toThrow('application_revoked');
      }
    } finally {
      await f.close();
    }
  }
);

it('retains only the original managed graph declaration after its live head is retracted', async () => {
  const f = await fixture(false, false, ['data.graph.forget']);
  try {
    const source = await f.add();
    const { data, inv } = await f.prepare([source]);
    const graph = await data.replaceGraph(inv, source, [], [], null, false);
    const args = { generationId: graph.generationId };
    const plan = await f.operation('data.graph.forget', args);
    expect(plan?.dependencies).toEqual([projectDependency(source)]);
    await mutateDataGraph(data, inv, 'data.graph.forget', args);
    const retained = await f.operation('data.graph.forget', args);
    expect(retained?.sourceDigest).toBe(plan?.sourceDigest);
    expect(await retained!.withRead(async () => 'original source')).toBe('original source');
    await expect(mutateDataGraph(data, inv, 'data.graph.forget', args)).rejects.toThrow();
    await expect(f.operation('data.graph.forget', { generationId: source.id })).rejects.toThrow();
    f.revoke();
    await expect(retained!.withRead(async () => 'revoked')).rejects.toThrow('application_revoked');
  } finally {
    await f.close();
  }
});

it('declares the default read head without opening a lease and rejects absence', async () => {
  const f = await fixture(false, false, ['data.read.begin']);
  try {
    const source = await f.add();
    const { buildId, publications, inv } = await f.prepare([source]);
    await expect(f.operation('data.read.begin', {})).rejects.toThrow('data_no_published_revision');
    await publications.call(inv, 'data.workspace.publish', { buildId });
    const plan = await f.operation('data.read.begin', {});
    expect(plan?.dependencies).toEqual([projectDependency(source)]);
    expect((await f.db.query('SELECT id FROM data_publication_readers')).rows).toHaveLength(0);
    expect(await plan!.withRead(async () => 'head')).toBe('head');
  } finally {
    await f.close();
  }
});

it('declares only a history page and fences changes to its ordering', async () => {
  const f = await fixture(false, false, ['data.workspace.history']);
  try {
    const older = await f.add();
    const first = await f.prepare([older]);
    await first.publications.call(first.inv, 'data.workspace.publish', { buildId: first.buildId });
    const newer = await f.add();
    const second = await f.prepare([newer]);
    await second.publications.call(second.inv, 'data.workspace.publish', {
      buildId: second.buildId
    });
    const plan = await f.operation('data.workspace.history', { offset: 1, limit: 1 });
    expect(plan?.dependencies).toEqual([projectDependency(older)]);
    expect(await plan!.withRead(async () => 'page')).toBe('page');
    const third = await f.prepare([newer]);
    await third.publications.call(third.inv, 'data.workspace.publish', { buildId: third.buildId });
    await expect(plan!.withRead(async () => 'page changed')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('rejects a source-bearing operation absent from the accepted application declaration', async () => {
  const f = await fixture();
  try {
    const source = await f.add();
    await expect(f.operation('data.read', { generationId: source.id })).rejects.toThrow(
      'application_dependency_source_unavailable'
    );
  } finally {
    await f.close();
  }
});

it.each([false, true])(
  'declares the pinned publication sources instead of current heads (collection=%s)',
  async (collection) => {
    const f = await fixture();
    try {
      const pinned = await f.add();
      if (pinned.source.resource.kind !== 'keeco') throw new Error('local source required');
      const read = await f.pin([pinned], collection);
      const originalPlan = await f.resolve(read);
      const lease = (
        await f.db.query('SELECT expires_at FROM data_publication_readers WHERE id=?', [
          read.readId
        ])
      ).rows;
      await f.add();
      await f.db.query('DELETE FROM data_heads WHERE generation_id=?', [pinned.id]);
      const plan = await f.resolve(read);
      expect(plan?.sourceDigest).toBe(originalPlan?.sourceDigest);
      expect(plan?.dependencies).toEqual([
        {
          capability: 'workspace.files.read',
          arguments: { path: `${pinned.source.resource.entityId}.txt` }
        }
      ]);
      expect(await plan!.withRead(async () => 'fixed publication')).toBe('fixed publication');
      expect(
        (
          await f.db.query('SELECT expires_at FROM data_publication_readers WHERE id=?', [
            read.readId
          ])
        ).rows
      ).toEqual(lease);
      await f.db.query('UPDATE data_publication_readers SET expires_at=? WHERE id=?', [
        Date.now() + 300000,
        read.readId
      ]);
      expect(await plan!.withRead(async () => 'renewed')).toBe('renewed');
      expect((await f.resolve(read))?.sourceDigest).toBe(plan?.sourceDigest);
      if (collection) await expect(f.resolve({ readId: read.readId })).rejects.toThrow();
      f.revoke();
      await expect(plan!.withRead(async () => 'must not consume')).rejects.toThrow(
        'application_revoked'
      );
    } finally {
      await f.close();
    }
  }
);

it.each(['closed', 'expired', 'run', 'metadata', 'collection'] as const)(
  'fences pinned publication %s changes',
  async (change) => {
    const f = await fixture();
    try {
      const pinned = await f.add();
      const read = await f.pin([pinned], change === 'collection');
      const plan = await f.resolve(read);
      expect(plan).not.toBeNull();
      if (change === 'closed')
        await f.db.query('DELETE FROM data_publication_readers WHERE id=?', [read.readId]);
      else if (change === 'expired')
        await f.db.query('UPDATE data_publication_readers SET expires_at=0 WHERE id=?', [
          read.readId
        ]);
      else if (change === 'run')
        await f.db.query('UPDATE data_publication_readers SET run_id=? WHERE id=?', [
          newEntityId(),
          read.readId
        ]);
      else if (change === 'collection')
        await f.db.query('DELETE FROM data_collections WHERE id=?', [read.collectionId!]);
      else
        await f.db.query(
          "UPDATE data_generations SET representation=json_set(representation,'$.source.revision','changed') WHERE id=?",
          [pinned.id]
        );
      await expect(plan!.withRead(async () => 'must not consume')).rejects.toThrow();
    } finally {
      await f.close();
    }
  }
);

it('reads the supported 512-source snapshot without exceeding the SQLite request limit', async () => {
  const f = await fixture();
  try {
    const project = await f.add();
    if (project.source.resource.kind !== 'keeco') throw new Error('local source required');
    for (let i = 1; i < 512; i++) await f.add(false);
    const plan = (await f.resolve())!;
    expect(plan.dependencies).toEqual([
      {
        capability: 'workspace.files.read',
        arguments: { path: `${project.source.resource.entityId}.txt` }
      }
    ]);
    expect(await plan.withRead(() => f.repository.catalog(f.scope))).toHaveLength(512);
    await f.add(false);
    await expect(f.resolve()).rejects.toThrow('application_dependency_source_limit');
  } finally {
    await f.close();
  }
}, 30000);

it.each([false, true])(
  'rejects the retired historical namespace without adopting its data (project=%s)',
  async (project) => {
    const f = await fixture(true);
    try {
      await f.add(project);
      if (!project) for (let i = 0; i < 512; i++) await f.add(false);
      await expect(f.resolve()).rejects.toThrow('data_plugin_binding_required');
    } finally {
      await f.close();
    }
  }
);

it('rejects a historical namespace with mismatched entry identity', async () => {
  const f = await fixture(true, true);
  try {
    await f.add();
    await expect(f.resolve()).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each(['name', 'source', 'head', 'addition'] as const)(
  'fences changed %s metadata before the next read',
  async (change) => {
    const f = await fixture();
    try {
      const row = await f.add();
      await f.add(false, newEntityId());
      const plan = (await f.resolve())!;
      expect(await plan.withRead(() => f.repository.catalog(f.scope))).toHaveLength(1);
      if (change === 'addition') await f.add(false);
      else if (change === 'head')
        await f.db.query('DELETE FROM data_heads WHERE generation_id=?', [row.id]);
      else
        await f.db.query(
          'UPDATE data_generations SET representation=json_set(representation,?,?) WHERE id=?',
          [change === 'name' ? '$.name' : '$.source.revision', 'changed', row.id]
        );
      await expect(plan.withRead(() => f.repository.catalog(f.scope))).rejects.toThrow(
        'sqlite_compare_and_swap_failed'
      );
    } finally {
      await f.close();
    }
  }
);

it('retains an empty restore archive proof and rejects original artifact revocation', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const args = await w.archive([]);
    const plan = await w.operation('data.workspace.restore', args);
    expect(plan).not.toBeNull();
    expect(plan!.dependencies).toEqual([]);
    await plan!.withRead(async () => {});
    await w.artifacts.remove(w.owner.tenantId, args.artifactId);
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('selects original project references from restore bytes without following live heads', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const row = await w.add();
    const args = await w.archive([row]);
    const plan = await w.operation('data.workspace.restore', args);
    expect(plan?.dependencies).toEqual([projectDependency(row)]);
    await w.add();
    expect((await w.operation('data.workspace.restore', args))?.sourceDigest).toBe(
      plan!.sourceDigest
    );
    await plan!.withRead(async () => {});
    w.denyArchive();
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('denies restore source enumeration before bytes when the original Data permission is absent', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const args = await w.archive([]);
    w.denyArchive();
    await expect(w.operation('data.workspace.restore', args)).rejects.toThrow();
    expect(w.archiveReads()).toBe(0);
  } finally {
    await w.close();
  }
});

it.each(['creator', 'digest'] as const)('rejects restore archive %s mismatch', async (change) => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const args = await w.archive([], change === 'creator' ? newEntityId() : undefined);
    if (change === 'digest') args.digest = textDigest('different bytes');
    await expect(w.operation('data.workspace.restore', args)).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('checks the current Run grant before archive bytes even while the application policy is open', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const args = await w.archive([]);
    w.denyArchiveGrant();
    await expect(w.operation('data.workspace.restore', args)).rejects.toThrow(
      'application_dependency_permission_required'
    );
    expect(w.archiveReads()).toBe(0);
  } finally {
    await w.close();
  }
});

it.each(['grant', 'run'] as const)(
  'rejects restore %s revocation after the callback final read',
  async (change) => {
    const w = await fixture(false, false, ['data.workspace.restore']);
    try {
      const args = await w.archive([]);
      const plan = await w.operation('data.workspace.restore', args);
      await expect(
        plan!.withRead(async () => {
          await w.db.query('SELECT 1');
          if (change === 'grant') w.denyArchiveGrant();
          else {
            const current = (await w.runs.getRun(w.run.id))!;
            await w.runs.advanceDriver(
              w.run.id,
              current.driverVersion,
              { status: 'canceled' },
              new Date()
            );
          }
        })
      ).rejects.toThrow();
    } finally {
      await w.close();
    }
  }
);

it('retains the original restore collection and rejects its removal', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const prepared = await w.prepare([], true);
    const args = { ...(await w.archive([])), collectionId: prepared.inv.collectionId };
    const plan = await w.operation('data.workspace.restore', args);
    expect(plan).not.toBeNull();
    await plan!.withRead(async () => {});
    await w.db.query('DELETE FROM data_collections WHERE id=?', [args.collectionId!]);
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('retains a valid restore archive with 513 non-project sources without a project dependency limit', async () => {
  const w = await fixture(false, false, ['data.workspace.restore']);
  try {
    const row = await w.add(false);
    const args = await w.archive(
      Array.from({ length: 513 }, () => ({
        ...row,
        id: newEntityId(),
        source: {
          ...row.source,
          resource: { kind: 'keeco' as const, owner: 'file', entityId: newEntityId() }
        }
      }))
    );
    const plan = await w.operation('data.workspace.restore', args);
    expect(plan?.dependencies).toEqual([]);
    await plan!.withRead(async () => {});
  } finally {
    await w.close();
  }
});

it('declares directory enumeration even for an empty directory and fences later listing changes', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    const plan = await w.operation('data.directory.sync', {});
    expect(plan?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    await plan!.withRead(async () => {});
    w.directoryLists.set('', [{ name: 'unsupported.bin', kind: 'file' }]);
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('declares exact recursive directories and supported file paths without reading file bytes', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    w.directoryLists.set('', [
      { name: 'docs', kind: 'directory' },
      { name: 'skip.bin', kind: 'file' }
    ]);
    w.directoryLists.set('docs', [
      { name: 'a.md', kind: 'file' },
      { name: 'empty', kind: 'directory' }
    ]);
    w.directoryLists.set('docs/empty', []);
    const shallow = await w.operation('data.directory.sync', {});
    expect(shallow?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    const recursive = await w.operation('data.directory.sync', { recursive: true });
    expect(recursive?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } },
      { capability: 'workspace.files.list', arguments: { prefix: 'docs' } },
      { capability: 'workspace.files.list', arguments: { prefix: 'docs/empty' } },
      { capability: 'workspace.files.read', arguments: { path: 'docs/a.md' } }
    ]);
    await recursive!.withRead(async () => {});
  } finally {
    await w.close();
  }
});

it('fences the original directory observation without granting removed source paths', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    const old = await w.add();
    await w.db.query(
      'INSERT INTO data_directories(owner_id,installation_id,scope_id,project_id,path,recursive,revision,sources) VALUES(?,?,?,?,?,?,?,?)',
      [
        w.scope.subjectId,
        w.application.installationId,
        w.scope.sessionId,
        w.projectId,
        '',
        0,
        1,
        JSON.stringify([{ path: 'removed.txt', source: old.source, generationId: old.id }])
      ]
    );
    const plan = await w.operation('data.directory.sync', {});
    expect(plan?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    await plan!.withRead(async () => {});
    await w.db.query('UPDATE data_directories SET revision=revision+1');
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('denies directory enumeration before listing when the current Run permission is absent', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    w.denyArchiveGrant();
    await expect(w.operation('data.directory.sync', {})).rejects.toThrow();
    expect(w.directoryListsRead()).toBe(0);
  } finally {
    await w.close();
  }
});

it('requires the original project list permission before enumerating a directory', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    w.deniedCapabilities.add('workspace.files.list');
    await expect(w.operation('data.directory.sync', {})).rejects.toThrow(
      'application_dependency_permission_required'
    );
    expect(w.directoryListsRead()).toBe(0);
  } finally {
    await w.close();
  }
});

it('rejects current project enumeration revocation after the final directory callback read', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    const plan = await w.operation('data.directory.sync', {});
    await expect(
      plan!.withRead(async () => {
        await w.db.query('SELECT 1');
        w.deniedCapabilities.add('workspace.files.list');
      })
    ).rejects.toThrow('application_dependency_permission_required');
  } finally {
    await w.close();
  }
});

it('checks the original directory collection before listing and retains its deletion fence', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    await expect(
      w.operation('data.directory.sync', { collectionId: newEntityId() })
    ).rejects.toThrow();
    expect(w.directoryListsRead()).toBe(0);
    const prepared = await w.prepare([], true);
    const args = { collectionId: prepared.inv.collectionId };
    const plan = await w.operation('data.directory.sync', args);
    await plan!.withRead(async () => {});
    await w.db.query('DELETE FROM data_collections WHERE id=?', [args.collectionId!]);
    await expect(plan!.withRead(async () => {})).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it('selects the real completed directory after its own revision advances and retains original history', async () => {
  const w = await fixture(false, false, ['data.directory.sync']);
  try {
    const args = { dryRun: false };
    expect(await w.executingDirectory(args)).toBeNull();
    const before = await w.operation('data.directory.sync', args);
    const first = await w.syncDirectory(args);
    await expect(before!.withRead!(async () => {})).rejects.toThrow();
    const completed = await w.executingDirectory(args);
    expect(completed?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    await completed!.withRead!(async () => {});
    const recorded = await w.recordedDirectory(args, first.evidence);
    expect(recorded?.dependencies).toEqual(completed!.dependencies);
    await w.syncDirectory(args);
    await expect(completed!.withRead!(async () => {})).rejects.toThrow();
    await recorded!.withRead!(async () => {});
    w.deniedCapabilities.add('workspace.files.list');
    await expect(recorded!.withRead!(async () => {})).rejects.toThrow(
      'application_dependency_permission_required'
    );
    w.deniedCapabilities.delete('workspace.files.list');
    await recorded!.withRead!(async () => {});
    await expect(w.recordedDirectory({ dryRun: true }, first.evidence)).rejects.toThrow();
  } finally {
    await w.close();
  }
});

it.each(['close', 'abort'] as const)(
  'expires retained executing directory reads when the original call %s',
  async (event) => {
    const w = await fixture(false, false, ['data.directory.sync']);
    try {
      const args = { dryRun: false };
      const original = await w.syncDirectory(args);
      const completed = await w.executingDirectory(args);
      const reads = w.directoryListsRead();
      original[event]();
      await expect(completed!.withRead!(async () => {})).rejects.toThrow(
        event === 'close' ? 'data_directory_call_expired' : 'directory_call_aborted'
      );
      expect(w.directoryListsRead()).toBe(reads);
    } finally {
      await w.close();
    }
  }
);

it.each(['close', 'abort'] as const)(
  'checks original call %s after awaiting directory permission',
  async (event) => {
    const w = await fixture(false, false, ['data.directory.sync']);
    try {
      const args = { dryRun: false };
      const original = await w.syncDirectory(args);
      const completed = await w.executingDirectory(args);
      const reads = w.directoryListsRead();
      w.duringPermission(async (capability) => {
        if (capability === 'workspace.files.list') {
          await Promise.resolve();
          original[event]();
        }
      });
      await expect(completed!.withRead!(async () => {})).rejects.toThrow();
      expect(w.directoryListsRead()).toBe(reads);
    } finally {
      await w.close();
    }
  }
);

async function historySelection(
  f: Awaited<ReturnType<typeof fixture>>,
  tool: keyof typeof dataChatSchemas,
  args: Record<string, unknown>,
  rows: Representation[],
  output: Record<string, unknown> = {},
  coverage: 'sources' | 'metadata-only' = 'sources',
  accessSource?: 'automation',
  maintenance = false
) {
  await f.runs.advanceDriver(f.run.id, f.run.driverVersion, { status: 'succeeded' }, new Date());
  const sourceRun = (await f.runs.getRun(f.run.id))!;
  const id = newEntityId();
  const principal = {
    ...sourceRun.input.principal!,
    ...(accessSource ? { source: accessSource } : {})
  };
  const binding = buildExecutionBinding({ ...sourceRun.binding!, principal });
  await f.runs.submitRun({
    runId: id,
    taskId: newEntityId(),
    tenantId: f.owner.tenantId,
    workspaceId: 'personal',
    authority: 'isolated-history-selector',
    idempotencyKey: id,
    idempotencyDigest: id,
    prompt: '',
    tools: [tool],
    budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
    binding,
    principal,
    history: null,
    executionKind: 'legacy',
    sessionContext: sourceRun.input.sessionContext!,
    now: new Date()
  });
  const pending = (await f.runs.getRun(id))!;
  await f.runs.advanceDriver(id, pending.driverVersion, { status: 'running' }, new Date());
  const accessRun = (await f.runs.getRun(id))!;
  const invocation = {
    subjectId: f.owner.ownerId,
    sessionId: f.scope.sessionId,
    operationId: sourceRun.id,
    installationId: f.application.installationId,
    releaseDigest: f.application.packageDigest
  };
  const receipt = {
    ...nativeToolEvidence({
      callId: 'tool:original',
      tool,
      arguments: args,
      value: {
        ...output,
        dataSourceEvidence: {
          version: 'keeco-data-source-evidence-v1',
          coverage,
          invocation,
          sources: rows.map((row) => ({ invocation, source: row.source }))
        }
      }
    })
  };
  // The declaration owner authenticates reader scopes and original ledgers in
  // application-permission-dependencies.sqlite. This port test isolates source selection.
  const observers = new Set<() => void>();
  const scope = {
    kind: 'session-evidence-source-scope' as const,
    active: true,
    onDispose: (callback: () => void) => {
      observers.add(callback);
      return () => {
        observers.delete(callback);
      };
    }
  };
  const select = (
    declaration: { dependencySourceDigest?: string } = {
      dependencySourceDigest: 'original declaration'
    }
  ) =>
    maintenance
      ? f.resolver.maintenance!(
          {
            purpose: 'session-compaction',
            principal,
            sessionId: f.scope.sessionId!,
            audience: 'members',
            snapshotDigest: 'original',
            sections: []
          },
          sourceRun,
          tool,
          args,
          receipt,
          {
            ...scope,
            kind: 'session-maintenance-evidence-scope',
            get active() {
              return scope.active;
            }
          },
          declaration
        )
      : f.resolver.historical!(accessRun, sourceRun, tool, args, receipt, scope, declaration);
  return {
    sourceRun,
    accessRun,
    invocation,
    receipt,
    select,
    scope,
    close: () => {
      scope.active = false;
      for (const callback of observers) callback();
    }
  };
}

it('selects historical Data references from the original receipt instead of current live heads', async () => {
  const f = await fixture();
  try {
    const original = await f.add();
    await f.add();
    const h = await historySelection(f, 'data.query', { question: 'Original' }, [original]);
    const resolution = await h.select();
    expect(resolution?.dependencies).toEqual([projectDependency(original)]);
    expect(await resolution!.withRead(async () => 'original')).toBe('original');
    expect((await f.runs.getRun(h.sourceRun.id))!.status).toBe('succeeded');
  } finally {
    await f.close();
  }
});

it.each([true, false])(
  'retains original resolved/static declaration shape for non-project sources (digest=%s)',
  async (dynamic) => {
    const f = await fixture();
    try {
      const row = await f.add(false);
      const h = await historySelection(f, 'data.query', { question: 'Original' }, [row]);
      const resolution = await h.select(dynamic ? { dependencySourceDigest: 'original' } : {});
      expect(resolution?.dependencies).toEqual([]);
      expect(resolution?.declarationBasis).toBe(dynamic ? undefined : 'static');
      expect(await resolution!.withRead(async () => 'domain consumer still required')).toBe(
        'domain consumer still required'
      );
    } finally {
      await f.close();
    }
  }
);

it('does not label missing historical dynamic project proof as static', async () => {
  const f = await fixture();
  try {
    const row = await f.add();
    const h = await historySelection(f, 'data.query', { question: 'Original' }, [row]);
    const resolution = await h.select({});
    expect(resolution?.declarationBasis).toBeUndefined();
    expect(resolution?.dependencies).toEqual([projectDependency(row)]);
  } finally {
    await f.close();
  }
});

it.each(['operationId', 'installationId', 'releaseDigest', 'subjectId', 'sessionId'] as const)(
  'refuses historical receipt rewritten %s',
  async (field) => {
    const f = await fixture();
    try {
      const h = await historySelection(f, 'data.query', { question: 'Original' }, [
        await f.add(false)
      ]);
      const output = JSON.parse(h.receipt.result.content);
      output.dataSourceEvidence.invocation[field] =
        field === 'releaseDigest' ? `sha256:${'b'.repeat(64)}` : newEntityId();
      h.receipt.result = { ...h.receipt.result, content: JSON.stringify(output) };
      await expect(h.select()).rejects.toThrow('application_dependency_source_unavailable');
    } finally {
      await f.close();
    }
  }
);

it.each(['application', 'scope', 'path'] as const)(
  'refuses historical %s changes before disclosing the consumed result',
  async (change) => {
    const f = await fixture();
    try {
      const row = await f.add();
      const h = await historySelection(f, 'data.query', { question: 'Original' }, [row]);
      const resolution = await h.select();
      await expect(
        resolution!.withRead(async () => {
          if (change === 'application') f.revoke();
          if (change === 'scope') h.close();
          if (change === 'path' && row.source.resource.kind === 'keeco')
            f.hidden.add(row.source.resource.entityId);
          return 'must not escape';
        })
      ).rejects.toThrow();
    } finally {
      await f.close();
    }
  }
);

it('preserves original identity across trusted-local and automation source labels for the same owner', async () => {
  const f = await fixture();
  try {
    const row = await f.add(false);
    const h = await historySelection(
      f,
      'data.query',
      { question: 'Original' },
      [row],
      {},
      'sources',
      'automation'
    );
    expect(h.accessRun.input.principal!.source).toBe('automation');
    expect(h.sourceRun.input.principal!.source).toBe('trusted-local');
    const selected = await h.select({});
    expect(await selected!.withRead(async () => 'authorized continuation')).toBe(
      'authorized continuation'
    );
    expect((await f.runs.getRun(h.sourceRun.id))!.input.principal!.source).toBe('trusted-local');
  } finally {
    await f.close();
  }
});

it.each(['data.collection.list', 'data.ingest'] as const)(
  'retains complete static history dependencies for %s',
  async (tool) => {
    const f = await fixture(false, false, [tool]);
    try {
      const row = await f.add();
      const path = projectDependency(row).arguments.path;
      const args = tool === 'data.ingest' ? { projectPath: path } : {};
      const h = await historySelection(
        f,
        tool,
        args,
        tool === 'data.ingest' ? [row] : [],
        {},
        tool === 'data.ingest' ? 'sources' : 'metadata-only'
      );
      const selected = await h.select({});
      expect(selected?.declarationBasis).toBe('static');
      expect(selected?.dependencies).toEqual(
        tool === 'data.ingest' ? [projectDependency(row)] : []
      );
      expect(await selected!.withRead(async () => true)).toBe(true);
    } finally {
      await f.close();
    }
  }
);

it.each([
  'source-binding',
  'current-binding',
  'current-cancel',
  'source-identity',
  'current-identity'
] as const)('refuses historical %s drift after selection', async (change) => {
  const f = await fixture();
  try {
    const h = await historySelection(f, 'data.query', { question: 'Original' }, [
      await f.add(false)
    ]);
    const selected = await h.select({});
    if (change === 'source-binding' || change === 'current-binding') {
      const run = change === 'source-binding' ? h.sourceRun : h.accessRun;
      const binding = buildExecutionBinding({
        ...run.binding!,
        budget: { ...run.binding!.budget, maxCalls: 12 }
      });
      await f.db.query('UPDATE agent_runs SET binding=? WHERE id=?', [
        JSON.stringify(binding),
        run.id
      ]);
    } else if (change === 'current-cancel') {
      await f.db.query("UPDATE agent_runs SET status='canceled' WHERE id=?", [h.accessRun.id]);
    } else {
      await f.db.query(
        "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id',?) WHERE id=?",
        [newEntityId(), change === 'source-identity' ? h.sourceRun.id : h.accessRun.id]
      );
    }
    let consumed = false;
    await expect(
      selected!.withRead(async () => {
        consumed = true;
      })
    ).rejects.toThrow('application_dependency_source_unavailable');
    expect(consumed).toBe(false);
  } finally {
    await f.close();
  }
});

it('selects original empty directory completion list dependency for a later Run', async () => {
  const f = await fixture(false, false, ['data.directory.sync']);
  try {
    const args = { projectPath: '', dryRun: true };
    const completed = await f.syncDirectory(args);
    const h = await historySelection(f, 'data.directory.sync', args, []);
    h.receipt.result = structuredClone(completed.evidence.result);
    const selected = await h.select();
    expect(selected?.declarationBasis).toBeUndefined();
    expect(selected?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    expect(await selected!.withRead(async () => 'original directory')).toBe('original directory');
    h.close();
    await expect(selected!.withRead(async () => 'late')).rejects.toThrow();
    completed.close();
  } finally {
    await f.close();
  }
});

it('does not treat a legacy empty query result as proof of no historical sources', async () => {
  const f = await fixture();
  try {
    const h = await historySelection(f, 'data.query', { question: 'Original' }, [
      await f.add(false)
    ]);
    h.receipt.result = { ...h.receipt.result, content: JSON.stringify({ sources: [] }) };
    await expect(h.select({})).rejects.toThrow('data_model_source_provenance_unavailable');
  } finally {
    await f.close();
  }
});

it('selects maintenance Data sources from the original receipt without a current access Run', async () => {
  const f = await fixture();
  try {
    const original = await f.add();
    await f.add();
    const h = await historySelection(
      f,
      'data.query',
      { question: 'Original' },
      [original],
      {},
      'sources',
      undefined,
      true
    );
    await f.runs.advanceDriver(
      h.accessRun.id,
      h.accessRun.driverVersion,
      { status: 'succeeded' },
      new Date()
    );
    const resolution = await h.select();
    expect(resolution?.dependencies).toEqual([projectDependency(original)]);
    expect(await resolution!.withRead(async () => 'original')).toBe('original');
    expect((await f.runs.getRun(h.sourceRun.id))!.binding).toEqual(h.sourceRun.binding);
    h.close();
    await expect(resolution!.withRead(async () => 'expired')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('selects maintenance directory completion under current list permission with a completed access fixture', async () => {
  const f = await fixture(false, false, ['data.directory.sync']);
  try {
    const args = { projectPath: '', dryRun: true };
    const completed = await f.syncDirectory(args);
    const h = await historySelection(
      f,
      'data.directory.sync',
      args,
      [],
      {},
      'sources',
      undefined,
      true
    );
    h.receipt.result = structuredClone(completed.evidence.result);
    await f.runs.advanceDriver(
      h.accessRun.id,
      h.accessRun.driverVersion,
      { status: 'succeeded' },
      new Date()
    );
    const selected = await h.select();
    expect(selected?.dependencies).toEqual([
      { capability: 'workspace.files.list', arguments: { prefix: '' } }
    ]);
    expect(await selected!.withRead(async () => 'original directory')).toBe('original directory');
    f.deniedCapabilities.add('workspace.files.list');
    await expect(selected!.withRead(async () => 'revoked')).rejects.toThrow();
    f.deniedCapabilities.delete('workspace.files.list');
    await selected!.withRead(async () => {});
    h.close();
    await expect(selected!.withRead(async () => {})).rejects.toThrow();
    completed.close();
  } finally {
    await f.close();
  }
});
