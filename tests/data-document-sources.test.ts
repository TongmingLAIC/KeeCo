import { mkdtemp, rm } from 'node:fs/promises';
import { AsyncResource } from 'node:async_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import {
  ArtifactService,
  FsBlobStore,
  SqlArtifactMetaStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { SqliteFileCatalog } from '../packages/files/src/sqlite.js';
import { documentResources } from '../packages/plugins/src/modules/data/adapters/documents.js';
import {
  DataPublications,
  exploreData,
  dataCollections,
  resolveDataCollection,
  type DataInvocation,
  type VersionRef
} from '@keeco/plugins/data';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  validateRecordedDataSource,
  recordedDataSourceRetention,
  DataSourceConsumption
} from '@keeco/plugins/data/host/source-consumption';
import { localDataArchives, dataArchiveSource } from '@keeco/plugins/data/host/archives';
import { openUnifiedDataStore, openDataPublications } from './helpers/local-stores.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-sources-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  await openSqliteArtifactMetaStore(db);
  const catalog = await SqliteFileCatalog.open(db, documents);
  const created = await catalog.command(actor, {
    commandId: 'create',
    expectedVersion: await catalog.version(actor),
    operation: { action: 'create-file', name: 'source.md', parentId: null }
  });
  const initial = await documents.readDocument(actor, created.id!, 0);
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'document', entityId: created.id! },
    revision: String(initial.version),
    digest: `sha256:${initial.digest.replace(/^sha256:/, '')}`,
    readMode: 'conditional'
  };
  const inv: DataInvocation = {
    subjectId: owner.ownerId,
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  const edit = async () => {
    const current = await documents.readDocument(actor, created.id!, 0),
      content = Buffer.from('Changed source');
    await documents.commitBatch(actor, created.id!, {
      expectedVersion: current.version,
      revision: {
        ...current,
        version: current.version + 1,
        content,
        digest: documentDigest(content)
      },
      proposals: [],
      receipt: { key: 'edit', digest: documentDigest(content), response: {} }
    });
  };
  return {
    root,
    db,
    documents,
    actor,
    source,
    originalText: new TextDecoder().decode(initial.content),
    inv,
    edit,
    resources: documentResources(documents, async () => actor)
  };
}
async function collectionPublication() {
  const w = await world();
  const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
  const created = (await dataCollections(w.db, data.authority, w.inv, 'data.collection.create', {
    name: 'Retained document'
  })) as { collectionId: string };
  const inv = await resolveDataCollection(w.db, w.inv, created.collectionId);
  const stored = await data.store(inv, w.source, 'document', null, 'source.md');
  const publications = await openDataPublications(w.db, data);
  const build = (await publications.call(inv, 'data.workspace.prepare', {
    generationIds: [stored.generationId]
  })) as { buildId: string };
  await publications.call(inv, 'data.workspace.publish', { buildId: build.buildId });
  const read = (await publications.call(inv, 'data.read.begin', {})) as {
    readId: string;
    revisionId: string;
  };
  return { ...w, inv, publications, read, build };
}
it.each(['removed', 'owner', 'installation'] as const)(
  'rejects a retained document whose collection is %s before selection',
  async (change) => {
    const w = await collectionPublication();
    if (change === 'removed')
      await w.db.query('DELETE FROM data_collections WHERE id=?', [w.inv.collectionId]);
    else
      await w.db.query(
        `UPDATE data_collections SET ${change === 'owner' ? 'owner_id' : 'installation_id'}=? WHERE id=?`,
        [newEntityId(), w.inv.collectionId]
      );
    await expect(DataPublications.selectReadSources(w.db, w.inv, w.read.readId)).rejects.toThrow(
      'data_collection_unavailable'
    );
    await expect(DataPublications.selectHeadSources(w.db, w.inv)).rejects.toThrow(
      'data_collection_unavailable'
    );
    await expect(DataPublications.selectHistorySources(w.db, w.inv)).rejects.toThrow(
      'data_collection_unavailable'
    );
    const expiresAt = Date.now() + 120000;
    await w.db.query('UPDATE data_publication_readers SET expires_at=? WHERE id=?', [
      expiresAt,
      w.read.readId
    ]);
    await expect(w.publications.reader(w.inv, w.read.readId)).rejects.toThrow();
    expect(
      (
        await w.db.query('SELECT expires_at FROM data_publication_readers WHERE id=?', [
          w.read.readId
        ])
      ).rows[0]?.expires_at
    ).toBe(expiresAt);
  }
);
it.each([
  ['reader', 'removed'],
  ['reader', 'owner'],
  ['reader', 'installation'],
  ['receipt', 'removed'],
  ['receipt', 'owner'],
  ['receipt', 'installation'],
  ['live-receipt', 'removed'],
  ['live-receipt', 'owner'],
  ['live-receipt', 'installation'],
  ['build-receipt', 'removed'],
  ['build-receipt', 'owner'],
  ['build-receipt', 'installation'],
  ['revision-receipt', 'removed'],
  ['revision-receipt', 'owner'],
  ['revision-receipt', 'installation'],
  ['head', 'removed'],
  ['head', 'owner'],
  ['head', 'installation'],
  ['history', 'removed'],
  ['history', 'owner'],
  ['history', 'installation'],
  ['history-receipt', 'removed'],
  ['history-receipt', 'owner'],
  ['history-receipt', 'installation']
] as const)(
  'fences %s consumption when its collection is %s during the original owner read',
  async (consumer, change) => {
    const w = await collectionPublication();
    const reader = await w.publications.reader(w.inv, w.read.readId);
    const selected =
      consumer === 'head'
        ? await DataPublications.selectHeadSources(w.db, w.inv)
        : consumer === 'history'
          ? await DataPublications.selectHistorySources(w.db, w.inv)
          : null;
    const outside = new AsyncResource('collection-control');
    const changeCollection = () =>
      outside.runInAsyncScope(() =>
        change === 'removed'
          ? w.db.query('DELETE FROM data_collections WHERE id=?', [w.inv.collectionId])
          : w.db.query(
              `UPDATE data_collections SET ${change === 'owner' ? 'owner_id' : 'installation_id'}=? WHERE id=?`,
              [newEntityId(), w.inv.collectionId]
            )
      );
    const read = w.resources.read.bind(w.resources);
    const authorize = w.resources.authorizeRead!.bind(w.resources);
    const changed =
      consumer === 'live-receipt'
        ? vi.spyOn(w.resources, 'read').mockImplementationOnce(async (...args) => {
            const result = await read(...args);
            await changeCollection();
            return result;
          })
        : vi.spyOn(w.resources, 'authorizeRead').mockImplementationOnce(async (...args) => {
            await authorize(...args);
            await changeCollection();
          });
    try {
      const consume = () =>
        selected
          ? selected.withRead(() => w.resources.authorizeRead!(w.inv, w.source))
          : consumer === 'reader'
            ? reader.view.list(w.inv)
            : validateRecordedDataSource(
                w.db,
                w.resources,
                w.inv,
                w.source,
                consumer === 'receipt'
                  ? { readId: w.read.readId }
                  : consumer === 'build-receipt'
                    ? { buildId: w.build.buildId }
                    : consumer === 'revision-receipt'
                      ? { revisionId: w.read.revisionId }
                      : consumer === 'history-receipt'
                        ? { revisionIds: [w.read.revisionId] }
                        : undefined
              );
      await expect(consume()).rejects.toThrow();
      if (change === 'removed')
        await w.db.query(
          'INSERT INTO data_collections(id,owner_id,installation_id,name,created_at) VALUES(?,?,?,?,?)',
          [
            w.inv.collectionId,
            w.inv.subjectId,
            w.inv.installationId,
            'Retained document',
            Date.now()
          ]
        );
      else
        await w.db.query('UPDATE data_collections SET owner_id=?,installation_id=? WHERE id=?', [
          w.inv.subjectId,
          w.inv.installationId,
          w.inv.collectionId
        ]);
      await consume();
    } finally {
      changed.mockRestore();
      outside.emitDestroy();
    }
  }
);
it('refuses a publication write after collection removal during its original source authorization', async () => {
  const w = await collectionPublication();
  const outside = new AsyncResource('collection-write-control');
  const authorize = w.resources.authorizeRead!.bind(w.resources);
  const changed = vi.spyOn(w.resources, 'authorizeRead').mockImplementationOnce(async (...args) => {
    await authorize(...args);
    await outside.runInAsyncScope(() =>
      w.db.query('DELETE FROM data_collections WHERE id=?', [w.inv.collectionId])
    );
  });
  try {
    await expect(
      w.publications.call(w.inv, 'data.workspace.protect', {
        revisionId: w.read.revisionId,
        protected: true
      })
    ).rejects.toThrow();
    expect(
      (await w.db.query('SELECT protected FROM data_publications WHERE id=?', [w.read.revisionId]))
        .rows[0]?.protected
    ).toBe(0);
  } finally {
    changed.mockRestore();
    outside.emitDestroy();
  }
});

it('rolls back a publication write if its collection owner changes in the final SQL transaction', async () => {
  const w = await collectionPublication();
  await w.db
    .query(`CREATE TEMP TRIGGER change_collection_owner AFTER UPDATE OF protected ON data_publications
    WHEN NEW.id='${w.read.revisionId}' BEGIN
    UPDATE data_collections SET owner_id='${newEntityId()}' WHERE id='${w.inv.collectionId}'; END`);
  await expect(
    w.publications.call(w.inv, 'data.workspace.protect', {
      revisionId: w.read.revisionId,
      protected: true
    })
  ).rejects.toThrow();
  expect(
    (await w.db.query('SELECT protected FROM data_publications WHERE id=?', [w.read.revisionId]))
      .rows[0]?.protected
  ).toBe(0);
  expect(
    (await w.db.query('SELECT owner_id FROM data_collections WHERE id=?', [w.inv.collectionId]))
      .rows[0]?.owner_id
  ).toBe(w.inv.subjectId);
});

it('rejects a changed conditional source while retaining an explicitly immutable historical version', async () => {
  const w = await world();
  await w.resources.validateRead!(w.inv, w.source);
  await w.edit();
  await expect(w.resources.validateRead!(w.inv, w.source)).rejects.toThrow('data_source_changed');
  await expect(
    w.resources.validateRead!(w.inv, { ...w.source, readMode: 'immutable' })
  ).resolves.toBeUndefined();
});

it('reads an actual frozen document revision after editing while live reads still refuse it', async () => {
  const w = await world();
  const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
  const stored = await data.store(w.inv, w.source, 'document', null, 'source.md');
  const publications = await openDataPublications(w.db, data);
  const build = (await publications.call(w.inv, 'data.workspace.prepare', {
    generationIds: [stored.generationId]
  })) as { buildId: string };
  const published = await publications.call(w.inv, 'data.workspace.publish', {
    buildId: build.buildId
  });
  const read = (await publications.call(w.inv, 'data.read.begin', {})) as { readId: string };
  await w.edit();
  await expect(w.resources.read(w.inv, w.source)).rejects.toThrow('data_source_changed');
  const pinned = await publications.reader(w.inv, read.readId);
  expect(
    await exploreData(pinned.view, w.inv, 'data.read', { generationId: stored.generationId })
  ).toMatchObject({ text: w.originalText });
  expect(published).toHaveProperty('id');
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, { readId: read.readId })
  ).resolves.toBeUndefined();
  await expect(validateRecordedDataSource(w.db, w.resources, w.inv, w.source)).rejects.toThrow(
    'data_source_changed'
  );
  await expect(
    validateRecordedDataSource(
      w.db,
      w.resources,
      w.inv,
      { ...w.source, revision: '9' },
      { readId: read.readId }
    )
  ).rejects.toThrow('data_source_outside_revision');
  await expect(
    validateRecordedDataSource(
      w.db,
      w.resources,
      { ...w.inv, operationId: newEntityId() },
      w.source,
      { readId: read.readId }
    )
  ).rejects.toThrow('data_read_context_unavailable');
  await publications.call(w.inv, 'data.read.close', { readId: read.readId });
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, { readId: read.readId })
  ).rejects.toThrow('data_read_context_unavailable');
});
it.each(['frozen-build', 'published-build', 'revision'] as const)(
  'consumes the actual %s after the original document changes',
  async (kind) => {
    const w = await world();
    const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
    const stored = await data.store(w.inv, w.source, 'document', null, 'source.md');
    const publications = await openDataPublications(w.db, data);
    const build = (await publications.call(w.inv, 'data.workspace.prepare', {
      generationIds: [stored.generationId]
    })) as { buildId: string };
    const reference =
      kind === 'frozen-build'
        ? {
            buildId: build.buildId,
            digest: (
              (await publications.call(w.inv, 'data.build.freeze', { buildId: build.buildId })) as {
                digest: string;
              }
            ).digest
          }
        : await (async () => {
            const published = (await publications.call(w.inv, 'data.workspace.publish', {
              buildId: build.buildId
            })) as { id: string };
            return kind === 'revision' ? { revisionId: published.id } : { buildId: build.buildId };
          })();
    await w.edit();
    await expect(validateRecordedDataSource(w.db, w.resources, w.inv, w.source)).rejects.toThrow(
      'data_source_changed'
    );
    await expect(
      validateRecordedDataSource(w.db, w.resources, w.inv, w.source, reference)
    ).resolves.toBeUndefined();
    const tool =
      kind === 'frozen-build'
        ? 'data.build.freeze'
        : kind === 'published-build'
          ? 'data.workspace.publish'
          : 'data.workspace.protect';
    const args =
      'revisionId' in reference
        ? { revisionId: reference.revisionId, protected: true }
        : { buildId: build.buildId };
    const output = (await publications.call(w.inv, tool, args)) as Record<string, unknown>;
    await expect(
      validateRecordedDataSource(
        w.db,
        w.resources,
        w.inv,
        w.source,
        recordedDataSourceRetention(tool, args, output, w.source)
      )
    ).resolves.toBeUndefined();
  }
);

it('consumes original multi-revision history evidence after the live document and history page change', async () => {
  const w = await world();
  const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
  const stored = await data.store(w.inv, w.source, 'document', null, 'source.md');
  const publications = await openDataPublications(w.db, data);
  const publish = async (generationId: string) => {
    const build = (await publications.call(w.inv, 'data.workspace.prepare', {
      generationIds: [generationId]
    })) as { buildId: string };
    return (await publications.call(w.inv, 'data.workspace.publish', {
      buildId: build.buildId
    })) as {
      id: string;
    };
  };
  const old = await publish(stored.generationId);
  await publish(stored.generationId);
  const args = { limit: 2 };
  const output = (await publications.call(w.inv, 'data.workspace.history', args)) as Record<
    string,
    unknown
  >;
  const retained = recordedDataSourceRetention('data.workspace.history', args, output, w.source);
  const rows = output.revisions as { id: string; state: string }[];
  for (const revisions of [
    [rows[0], rows[0]],
    rows.map((row) => ({ ...row, state: 'pruned' })),
    [{ id: old.id, state: 'unknown' }]
  ])
    expect(() =>
      recordedDataSourceRetention(
        'data.workspace.history',
        args,
        { ...output, revisions },
        w.source
      )
    ).toThrow('data_model_evidence_invalid');
  await w.edit();
  if (w.source.resource.kind !== 'keeco') throw new Error('unexpected_test_source');
  const current = await w.documents.readDocument(w.actor, w.source.resource.entityId, 0);
  const nextSource = {
    ...w.source,
    revision: String(current.version),
    digest: `sha256:${current.digest.replace(/^sha256:/, '')}`
  };
  const next = await data.store(w.inv, nextSource, 'document', stored.generationId, 'source.md');
  await publish(next.generationId);
  await expect(validateRecordedDataSource(w.db, w.resources, w.inv, w.source)).rejects.toThrow(
    'data_source_changed'
  );
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, retained)
  ).resolves.toBeUndefined();
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, nextSource, retained)
  ).rejects.toThrow('data_source_outside_revision');
  await w.db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [old.id]);
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, retained)
  ).rejects.toThrow('data_revision_unavailable');
});

it.each(['parent', 'epoch', 'generations', 'changes'] as const)(
  'rejects mismatched original prepare %s facts even for an accessible source',
  async (change) => {
    const w = await world();
    const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
    const stored = await data.store(w.inv, w.source, 'document', null, 'source.md');
    const publications = await openDataPublications(w.db, data);
    const args = { generationIds: [stored.generationId] };
    const output = (await publications.call(w.inv, 'data.workspace.prepare', args)) as Record<
      string,
      unknown
    >;
    await validateRecordedDataSource(
      w.db,
      w.resources,
      w.inv,
      w.source,
      recordedDataSourceRetention('data.workspace.prepare', args, output, w.source)
    );
    await publications.call(w.inv, 'data.build.freeze', { buildId: output.buildId });
    await publications.call(w.inv, 'data.workspace.publish', { buildId: output.buildId });
    await w.edit();
    await validateRecordedDataSource(
      w.db,
      w.resources,
      w.inv,
      w.source,
      recordedDataSourceRetention('data.workspace.prepare', args, output, w.source)
    );
    await expect(
      validateRecordedDataSource(
        w.db,
        w.resources,
        w.inv,
        w.source,
        recordedDataSourceRetention(
          'data.workspace.prepare',
          change === 'generations' ? { generationIds: [] } : args,
          {
            ...output,
            ...(change === 'parent' ? { revisionId: newEntityId() } : {}),
            ...(change === 'epoch' ? { epoch: 99 } : {}),
            ...(change === 'changes'
              ? { changes: { added: [], modified: [], unchanged: [], removed: [] } }
              : {})
          },
          w.source
        )
      )
    ).rejects.toThrow('data_preparation_changed');
  }
);

it('keeps a prepared build live and rejects forged retained digests and outside sources', async () => {
  const w = await world();
  const data = await openUnifiedDataStore(w.db, w.resources, {}, { authorize: async () => {} });
  const stored = await data.store(w.inv, w.source, 'document', null, 'source.md');
  const publications = await openDataPublications(w.db, data);
  const prepared = (await publications.call(w.inv, 'data.workspace.prepare', {
    generationIds: [stored.generationId]
  })) as { buildId: string };
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, { ...w.source, revision: '99' }, prepared)
  ).rejects.toThrow('data_source_outside_revision');
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, {
      ...prepared,
      digest: 'sha256:' + '0'.repeat(64)
    })
  ).rejects.toThrow('data_build_digest_mismatch');
  await w.edit();
  await expect(
    validateRecordedDataSource(
      w.db,
      w.resources,
      w.inv,
      w.source,
      recordedDataSourceRetention(
        'data.workspace.prepare',
        { generationIds: [stored.generationId] },
        prepared,
        w.source
      )
    )
  ).rejects.toThrow('data_source_changed');
});

it('consumes original export and restored-build evidence while retaining the real archive owner', async () => {
  const w = await world();
  const artifacts = new ArtifactService(
    new SqlArtifactMetaStore(sqliteEngine(w.db)),
    new FsBlobStore(join(w.root, 'blobs'))
  );
  const archives = localDataArchives({
    artifacts,
    actor: async () => w.actor,
    subjectId: w.inv.subjectId
  });
  const owner = (source: VersionRef) =>
    source.resource.kind === 'keeco' && source.resource.owner === 'data-archive'
      ? archives
      : w.resources;
  const resources = {
    read: (inv: DataInvocation, source: VersionRef) => owner(source).read(inv, source),
    authorizeRead: (inv: DataInvocation, source: VersionRef) =>
      owner(source).authorizeRead!(inv, source)
  };
  const operation = async (scoped = false) => {
    let active = 0;
    const consumed = new DataSourceConsumption({
      read: (inv, source) => {
        if (scoped && !active) throw new Error('original_archive_read_scope_missing');
        return resources.read(inv, source);
      },
      authorizeRead: (inv, source) => {
        if (scoped && !active) throw new Error('original_archive_read_scope_missing');
        return resources.authorizeRead(inv, source);
      }
    });
    const data = await openUnifiedDataStore(
      w.db,
      consumed.resources,
      {},
      {
        authorize: async () => {},
        withRead: async (_inv, task) => {
          active++;
          try {
            return await task();
          } finally {
            active--;
          }
        }
      }
    );
    const publications = await openDataPublications(w.db, data, {
      put: async (content, name, idempotencyKey) => {
        expect(active).toBe(0);
        const saved = await artifacts.put({
          tenantId: w.actor.tenantId,
          createdBy: w.actor.userId,
          name,
          mediaType: 'application/json',
          idempotencyKey,
          content: (async function* () {
            yield Buffer.from(content);
          })()
        });
        return { artifactId: saved.record.id, digest: saved.record.digest! };
      },
      read: (artifactId, digest) =>
        consumed.resources.read(w.inv, dataArchiveSource(artifactId, digest))
    });
    return { consumed, data, publications };
  };
  const initial = await operation();
  const stored = await initial.data.store(w.inv, w.source, 'document', null, 'source.md');
  const build = (await initial.publications.call(w.inv, 'data.workspace.prepare', {
    generationIds: [stored.generationId]
  })) as { buildId: string };
  const published = (await initial.publications.call(w.inv, 'data.workspace.publish', {
    buildId: build.buildId
  })) as { id: string };
  await w.edit();
  const exported = await operation(true);
  const exportArgs = { revisionId: published.id };
  const output = (await exported.publications.call(
    w.inv,
    'data.workspace.export',
    exportArgs
  )) as Record<string, unknown>;
  for (const { source } of exported.consumed.snapshot())
    await validateRecordedDataSource(
      w.db,
      resources,
      w.inv,
      source,
      recordedDataSourceRetention('data.workspace.export', exportArgs, output, source)
    );
  expect(exported.consumed.snapshot()).toHaveLength(1);
  const restored = await operation(true);
  const restoreArgs = { artifactId: output.artifactId, digest: output.digest };
  const builds = (await w.db.query('SELECT id FROM data_publication_builds ORDER BY id')).rows;
  const selected = await archives.selectSources(
    w.db,
    w.inv,
    String(output.artifactId),
    String(output.digest)
  );
  expect(selected.catalog.map((entry) => entry.source)).toEqual([w.source]);
  expect((await w.db.query('SELECT id FROM data_publication_builds ORDER BY id')).rows).toEqual(
    builds
  );
  const withRead = restored.data.authority.withRead!;
  restored.data.authority.withRead = (inv, task) => selected.withRead(() => withRead(inv, task));
  const result = (await restored.publications.call(
    w.inv,
    'data.workspace.restore',
    restoreArgs
  )) as Record<string, unknown>;
  expect(restored.consumed.snapshot()).toHaveLength(2);
  for (const { source } of restored.consumed.snapshot())
    await validateRecordedDataSource(
      w.db,
      resources,
      w.inv,
      source,
      recordedDataSourceRetention('data.workspace.restore', restoreArgs, result, source)
    );
  const archive = restored.consumed
    .snapshot()
    .find(
      ({ source }) => source.resource.kind === 'keeco' && source.resource.owner === 'data-archive'
    )!.source;
  expect(
    recordedDataSourceRetention('data.workspace.restore', restoreArgs, result, archive)
  ).toBeUndefined();
  await artifacts.remove(w.actor.tenantId, String(output.artifactId));
  await expect(
    validateRecordedDataSource(
      w.db,
      resources,
      w.inv,
      archive,
      recordedDataSourceRetention('data.workspace.restore', restoreArgs, result, archive)
    )
  ).rejects.toThrow();
});

it('checks the original digest and honors cancellation before reading', async () => {
  const w = await world();
  await expect(
    w.resources.authorizeRead!(w.inv, { ...w.source, digest: 'sha256:' + 'b'.repeat(64) })
  ).rejects.toThrow('data_source_changed');
  const controller = new AbortController();
  controller.abort(new Error('source canceled'));
  const read = vi.spyOn(w.documents, 'readDocument');
  try {
    await expect(
      w.resources.authorizeRead!({ ...w.inv, signal: controller.signal }, w.source)
    ).rejects.toThrow('source canceled');
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});
it('rechecks the original actor after the real version read', async () => {
  const w = await world();
  let reads = 0;
  const resources = documentResources(w.documents, async () => {
    if (++reads > 1) throw new Error('source permission revoked');
    return w.actor;
  });
  await expect(resources.authorizeRead!(w.inv, w.source)).rejects.toThrow(
    'source permission revoked'
  );
});
it('rejects a conditional source edited while the selected version is read', async () => {
  const w = await world();
  const original = w.documents.readDocument.bind(w.documents);
  let changed = false;
  const read = vi
    .spyOn(w.documents, 'readDocument')
    .mockImplementation(async (actor, id, version) => {
      const result = await original(actor, id, version);
      if (version === Number(w.source.revision) && !changed) {
        changed = true;
        await w.edit();
      }
      return result;
    });
  try {
    await expect(w.resources.read(w.inv, w.source)).rejects.toThrow('data_source_changed');
  } finally {
    read.mockRestore();
  }
});
