import { AsyncResource } from 'node:async_hooks';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  selectDataGraphSources,
  dataCollections,
  mutateDataGraph,
  textDigest,
  type DataInvocation,
  type DataResourceOwner,
  type VersionRef
} from '@keeco/plugins/data';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  recordedDataSourceRetention,
  validateRecordedDataSource
} from '@keeco/plugins/data/host/source-consumption';
import { openUnifiedDataStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-graph-selection-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const inv: DataInvocation = {
    subjectId: owner.ownerId,
    sessionId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'b'.repeat(64),
    signal: new AbortController().signal
  };
  let allowed = true;
  const path = (source: VersionRef) => {
    if (!allowed) throw new Error('source_denied');
    if (source.resource.kind !== 'keeco') throw new Error('source_unavailable');
    return join(root, source.resource.entityId);
  };
  const resources: DataResourceOwner = {
    read: async (_inv, source) => {
      const text = await readFile(path(source), 'utf8');
      if (textDigest(text) !== source.digest) throw new Error('data_source_changed');
      return text;
    },
    authorizeRead: async (_inv, source) => access(path(source))
  };
  const store = await openUnifiedDataStore(db, resources, {}, { authorize: async () => {} });
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'test-file', entityId: newEntityId() },
    revision: '1',
    digest: textDigest('Alpha knows Beta'),
    readMode: 'conditional'
  };
  await writeFile(path(source), 'Alpha knows Beta');
  const document = await store.store(inv, source, 'document', null, 'source.md');
  const graph = await mutateDataGraph(store, inv, 'data.graph.replace', {
    generationId: document.generationId,
    truncated: false,
    triples: [
      { subject: 'Alpha', relation: 'knows', object: 'Beta', quote: 'Alpha knows Beta', offset: 0 }
    ]
  });
  return {
    db,
    inv,
    store,
    resources,
    source,
    document,
    graph,
    path,
    allow: (value: boolean) => {
      allowed = value;
    }
  };
}

it('retains exact graph references across a real retraction without restoring its live head or granting source access', async () => {
  const w = await world();
  const read = vi.spyOn(w.resources, 'read');
  const selected = await selectDataGraphSources(w.db, w.inv, w.graph.generationId);
  expect(selected.catalog).toEqual([
    { id: w.graph.generationId, name: 'source.md', kind: 'graph', source: w.source }
  ]);
  expect(read).not.toHaveBeenCalled();
  expect(Object.isFrozen(selected.catalog[0]!.source.resource)).toBe(true);
  w.store.authority.withRead = (_inv, task) => selected.withRead(task);
  const result = await mutateDataGraph(w.store, w.inv, 'data.graph.forget', {
    generationId: w.graph.generationId
  });
  expect(result).toMatchObject({ retracted: true, generationId: w.graph.generationId });
  expect((await w.store.catalog(w.inv)).map((entry) => entry.id)).toEqual([
    w.document.generationId
  ]);
  const after = await selectDataGraphSources(
    w.db,
    { ...w.inv, operationId: newEntityId() },
    w.graph.generationId
  );
  expect(after.catalog).toEqual(selected.catalog);
  await after.withRead(() => w.resources.read(w.inv, w.source));
  w.allow(false);
  await expect(after.withRead(() => w.resources.read(w.inv, w.source))).rejects.toThrow(
    'source_denied'
  );
  w.allow(true);
  await after.withRead(() => w.resources.read(w.inv, w.source));
  await expect(
    mutateDataGraph(w.store, w.inv, 'data.graph.forget', { generationId: w.graph.generationId })
  ).rejects.toThrow('data_source_unavailable');
});

it('requires a managed graph and the original owner and session binding', async () => {
  const w = await world();
  await expect(selectDataGraphSources(w.db, w.inv, w.document.generationId)).rejects.toThrow();
  const missingSession = { ...w.inv };
  delete missingSession.sessionId;
  for (const inv of [
    { ...w.inv, subjectId: newEntityId() },
    { ...w.inv, sessionId: newEntityId() },
    missingSession
  ])
    await expect(selectDataGraphSources(w.db, inv, w.graph.generationId)).rejects.toThrow();
});

it.each([
  'subjectId',
  'sessionId',
  'operationId',
  'installationId',
  'releaseDigest',
  'collectionId'
] as const)('rejects mutation of the original graph %s scope', async (field) => {
  const w = await world();
  const request = { ...w.inv };
  const selected = await selectDataGraphSources(w.db, request, w.graph.generationId);
  await expect(
    selected.withRead(async () => {
      await w.resources.read(w.inv, w.source);
      request[field] = newEntityId();
    })
  ).rejects.toThrow('data_graph_source_scope_changed');
});

it.each(['generationId', 'retracted', 'originalDeleted', 'publishedRevisionsChanged'] as const)(
  'rejects an original retraction receipt with inconsistent %s',
  async (field) => {
    const w = await world();
    const args = { generationId: w.graph.generationId };
    const output = await mutateDataGraph(w.store, w.inv, 'data.graph.forget', args);
    expect(() =>
      recordedDataSourceRetention(
        'data.graph.forget',
        args,
        {
          ...output,
          [field]: field === 'generationId' ? newEntityId() : field !== 'retracted'
        },
        w.source
      )
    ).toThrow('data_model_evidence_invalid');
  }
);

it.each(['delete', 'owner_id', 'installation_id'] as const)(
  'fences a graph collection %s after the last read and recovers after restoration',
  async (change) => {
    const w = await world();
    const collection = (await dataCollections(
      w.db,
      w.store.authority,
      w.inv,
      'data.collection.create',
      { name: 'Graph collection' }
    )) as { collectionId: string };
    const request = { ...w.inv, collectionId: collection.collectionId };
    const original = (
      await w.db.query('SELECT * FROM data_collections WHERE id=?', [collection.collectionId])
    ).rows[0]!;
    const selected = await selectDataGraphSources(w.db, request, w.graph.generationId);
    const outside = new AsyncResource('graph-collection-control');
    try {
      await expect(
        selected.withRead(async () => {
          await w.resources.read(request, w.source);
          await outside.runInAsyncScope(() =>
            change === 'delete'
              ? w.db.query('DELETE FROM data_collections WHERE id=?', [collection.collectionId])
              : w.db.query(`UPDATE data_collections SET ${change}=? WHERE id=?`, [
                  newEntityId(),
                  collection.collectionId
                ])
          );
        })
      ).rejects.toThrow();
      await expect(selectDataGraphSources(w.db, request, w.graph.generationId)).rejects.toThrow(
        'data_collection_unavailable'
      );
      await w.db.query(
        'INSERT OR REPLACE INTO data_collections(id,owner_id,installation_id,name,created_at) VALUES(?,?,?,?,?)',
        [
          original.id!,
          original.owner_id!,
          original.installation_id!,
          original.name!,
          original.created_at!
        ]
      );
      await selected.withRead(() => w.resources.read(request, w.source));
    } finally {
      outside.emitDestroy();
    }
  }
);

it('matches the original retraction receipt to its source and still checks live bytes', async () => {
  const w = await world();
  const args = { generationId: w.graph.generationId };
  const output = await mutateDataGraph(w.store, w.inv, 'data.graph.forget', args);
  const retention = recordedDataSourceRetention('data.graph.forget', args, output, w.source);
  await validateRecordedDataSource(w.db, w.resources, w.inv, w.source, retention);
  const other: VersionRef = {
    ...w.source,
    resource: { kind: 'keeco', owner: 'test-file', entityId: newEntityId() }
  };
  await writeFile(w.path(other), 'Alpha knows Beta');
  await expect(
    validateRecordedDataSource(
      w.db,
      w.resources,
      w.inv,
      other,
      recordedDataSourceRetention('data.graph.forget', args, output, other)
    )
  ).rejects.toThrow('data_source_outside_revision');
  await writeFile(w.path(w.source), 'changed original bytes');
  await expect(
    validateRecordedDataSource(w.db, w.resources, w.inv, w.source, retention)
  ).rejects.toThrow('data_source_changed');
});

it.each(['generation', 'source', 'session', 'kind'] as const)(
  'fences graph %s changes after the final consumer read',
  async (change) => {
    const w = await world();
    const selected = await selectDataGraphSources(w.db, w.inv, w.graph.generationId);
    const outside = new AsyncResource('graph-source-control');
    try {
      await expect(
        selected.withRead(async () => {
          await w.resources.read(w.inv, w.source);
          await outside.runInAsyncScope(async () => {
            if (change === 'generation')
              await w.db.query('DELETE FROM data_generations WHERE id=?', [w.graph.generationId]);
            else if (change === 'session')
              await w.db.query('DELETE FROM data_session_sources WHERE session_id=?', [
                w.inv.sessionId!
              ]);
            else
              await w.db.query(
                `UPDATE data_generations SET representation=json_set(representation,'$.${change === 'source' ? 'source.revision' : 'kind'}',?) WHERE id=?`,
                [change === 'source' ? '2' : 'document', w.graph.generationId]
              );
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it('expires detached graph SQL and retains the original cancellation signal', async () => {
  const w = await world();
  const controller = new AbortController();
  const request = { ...w.inv, signal: controller.signal };
  const selected = await selectDataGraphSources(w.db, request, w.graph.generationId);
  let release!: () => void, late!: Promise<unknown>;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await selected.withRead(async () => {
    late = gate.then(() => w.db.query('SELECT 1'));
  });
  const rejected = expect(late).rejects.toThrow();
  release();
  await rejected;
  controller.abort(new Error('graph cancelled'));
  request.signal = new AbortController().signal;
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow('graph cancelled');
});
