import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { encodeDataArchive, textDigest, type DataInvocation } from '@keeco/plugins/data';
import { dataArchiveSource, localDataArchives } from '@keeco/plugins/data/host/archives';
import { DataSourceConsumption } from '@keeco/plugins/data/host/source-consumption';
import { SqliteDatabase } from '@keeco/storage';
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openUnifiedDataStore, openDataPublications } from './helpers/local-stores.js';
import { applyDataSchema } from '@keeco/local-schema';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world(content = '{"format":"keeco-data-bundle","version":1,"sources":[]}') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-archive-source-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanup.push(() => db.close());
  await ensureTestLocalOwner(db);
  const metadata = await openSqliteArtifactMetaStore(db);
  const artifacts = new ArtifactService(metadata, new FsBlobStore(join(root, 'blobs')));
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const saved = await artifacts.put({
    tenantId: actor.tenantId,
    createdBy: actor.userId,
    name: 'archive.json',
    mediaType: 'application/json',
    content: (async function* () {
      yield Buffer.from(content);
    })()
  });
  const inv: DataInvocation = {
    subjectId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  let allowed = true;
  const owner = localDataArchives({
    subjectId: inv.subjectId,
    artifacts,
    actor: async () => {
      if (!allowed) throw new Error('archive permission revoked');
      return actor;
    }
  });
  const source = dataArchiveSource(saved.record.id, textDigest(content));
  return {
    root,
    blobKey: saved.record.blobKey!,
    db,
    artifacts,
    actor,
    content,
    source,
    artifactId: saved.record.id,
    inv,
    owner,
    allow: (value: boolean) => {
      allowed = value;
    }
  };
}

it('selects exact sources from an authorized real archive without restoring data or exposing content', async () => {
  const text = 'Archived document body';
  const source = {
    resource: { kind: 'keeco' as const, owner: 'project-file', entityId: newEntityId() },
    revision: '1',
    digest: textDigest(text),
    readMode: 'conditional' as const
  };
  const representation = {
    id: newEntityId(),
    name: 'source.md',
    kind: 'document' as const,
    source,
    text,
    columns: [],
    rows: [],
    vector: []
  };
  const w = await world(encodeDataArchive([representation]));
  const selected = await w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest);
  expect(selected.source).toEqual(w.source);
  expect(selected.catalog).toEqual([
    { id: representation.id, name: 'source.md', kind: 'document', source }
  ]);
  expect(Object.isFrozen(selected.catalog[0]!.source.resource)).toBe(true);
  expect(
    (await w.db.query("SELECT name FROM sqlite_master WHERE name LIKE 'data_%'")).rows
  ).toEqual([]);
  await selected.withRead(async () => {
    await w.db.query('SELECT 1');
  });
});

it('retains the original empty archive and rejects revoked access after the final callback read', async () => {
  const w = await world();
  const selected = await w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest);
  expect(selected.catalog).toEqual([]);
  await expect(
    selected.withRead(async () => {
      await w.db.query('SELECT 1');
      w.allow(false);
    })
  ).rejects.toThrow('archive permission revoked');
  w.allow(true);
  await selected.withRead(async () => {});
});

it.each(['deleted', 'creator', 'digest'] as const)(
  'fences original archive %s changes after the final callback read',
  async (change) => {
    const w = await world();
    const selected = await w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest);
    const outside = new AsyncResource('archive-owner-control');
    try {
      await expect(
        selected.withRead(async () => {
          await w.db.query('SELECT 1');
          await outside.runInAsyncScope(async () => {
            if (change === 'deleted') await w.artifacts.remove(w.actor.tenantId, w.artifactId);
            else if (change === 'creator')
              await w.db.query('UPDATE artifacts SET created_by=? WHERE id=?', [
                newEntityId(),
                w.artifactId
              ]);
            else
              await w.db.query('UPDATE artifacts SET digest=? WHERE id=?', [
                'sha256:' + '0'.repeat(64),
                w.artifactId
              ]);
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it('rejects malformed archives and cross-owner selection before returning source references', async () => {
  const w = await world('not a data archive');
  await expect(w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest)).rejects.toThrow();
  await expect(
    w.owner.selectSources(
      w.db,
      { ...w.inv, subjectId: newEntityId() },
      w.artifactId,
      w.source.digest
    )
  ).rejects.toThrow('data_archive_unavailable');
});

it('rechecks actual archive bytes even when immutable metadata and digest fields have not changed', async () => {
  const w = await world();
  const selected = await w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest);
  await writeFile(join(w.root, 'blobs', w.blobKey), 'changed bytes');
  await expect(w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest)).rejects.toThrow(
    'data_archive_digest_mismatch'
  );
  await expect(selected.withRead(async () => {})).rejects.toThrow('data_archive_digest_mismatch');
  await writeFile(join(w.root, 'blobs', w.blobKey), w.content);
  await selected.withRead(async () => {});
});

it('rolls back a consuming SQL transaction when its original archive is revoked by the final write', async () => {
  const w = await world();
  const selected = await w.owner.selectSources(w.db, w.inv, w.artifactId, w.source.digest);
  await w.db.query('CREATE TABLE archive_selection_probe(value TEXT)');
  await w.db
    .query(`CREATE TEMP TRIGGER revoke_archive_after_write AFTER INSERT ON archive_selection_probe BEGIN
    UPDATE artifacts SET status='deleted' WHERE id='${w.artifactId}'; END`);
  await expect(
    selected.withRead(() =>
      w.db.query("INSERT INTO archive_selection_probe VALUES('should rollback')")
    )
  ).rejects.toThrow();
  expect((await w.db.query('SELECT * FROM archive_selection_probe')).rows).toEqual([]);
  expect(await w.owner.read(w.inv, w.source)).toBe(w.content);
});

it.each([
  'subjectId',
  'installationId',
  'releaseDigest',
  'sessionId',
  'collectionId',
  'operationId'
] as const)('does not reuse an archive selection after its original %s changes', async (field) => {
  const w = await world();
  const request = { ...w.inv };
  const selected = await w.owner.selectSources(w.db, request, w.artifactId, w.source.digest);
  request[field] =
    field === 'releaseDigest' ? 'sha256:' + 'a'.repeat(64) + 'changed' : newEntityId();
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow(
    'data_archive_scope_changed'
  );
});

it('keeps original archive cancellation and expires callback SQL before tail authorization finishes', async () => {
  const w = await world();
  let checks = 0;
  let enterTail!: () => void, releaseTail!: () => void, releaseLate!: () => void;
  const tailEntered = new Promise<void>((resolve) => {
    enterTail = resolve;
  });
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const lateGate = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  const owner = localDataArchives({
    artifacts: w.artifacts,
    subjectId: w.inv.subjectId,
    actor: async () => {
      if (++checks === 5) {
        enterTail();
        await tailGate;
      }
      return w.actor;
    }
  });
  const controller = new AbortController();
  const request = { ...w.inv, signal: controller.signal };
  const selected = await owner.selectSources(w.db, request, w.artifactId, w.source.digest);
  let late!: Promise<unknown>;
  const pending = selected.withRead(async () => {
    late = lateGate.then(() => w.db.query('SELECT 1'));
  });
  try {
    await tailEntered;
    const rejected = expect(late).rejects.toThrow();
    releaseLate();
    await rejected;
  } finally {
    releaseTail();
    await pending;
  }
  controller.abort(new Error('archive cancelled'));
  request.signal = new AbortController().signal;
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow('archive cancelled');
});

it('checks the original collection before archive selection and during consumption, then recovers', async () => {
  const w = await world();
  await applyDataSchema(w.db);
  const collectionId = newEntityId();
  const request = { ...w.inv, collectionId };
  await expect(
    w.owner.selectSources(w.db, request, w.artifactId, w.source.digest)
  ).rejects.toThrow();
  const restoreCollection = () =>
    w.db.query(
      'INSERT INTO data_collections(id,owner_id,installation_id,name,created_at) VALUES(?,?,?,?,?)',
      [collectionId, w.inv.subjectId, w.inv.installationId, 'Archive test', Date.now()]
    );
  await restoreCollection();
  const selected = await w.owner.selectSources(w.db, request, w.artifactId, w.source.digest);
  const outside = new AsyncResource('archive-collection-control');
  try {
    await expect(
      selected.withRead(async () => {
        await outside.runInAsyncScope(() =>
          w.db.query('DELETE FROM data_collections WHERE id=?', [collectionId])
        );
      })
    ).rejects.toThrow();
    await restoreCollection();
    await selected.withRead(async () => {});
  } finally {
    outside.emitDestroy();
  }
});

it('retains the real archive even when it contains no original sources, and rechecks access', async () => {
  const w = await world();
  const consumed = new DataSourceConsumption(w.owner);
  expect(await consumed.resources.read(w.inv, w.source)).toBe(w.content);
  expect(consumed.snapshot()).toHaveLength(1);
  w.allow(false);
  await expect(consumed.validate()).rejects.toThrow('archive permission revoked');
  w.allow(true);
  await expect(consumed.validate()).resolves.toBeUndefined();
  await w.artifacts.remove(
    w.actor.tenantId,
    w.source.resource.kind === 'keeco' ? w.source.resource.entityId : ''
  );
  await expect(consumed.validate()).rejects.toThrow();
});

it('rejects cross-owner consumption, wrong immutable digests, and canceled invocations', async () => {
  const w = await world();
  await expect(w.owner.read({ ...w.inv, subjectId: newEntityId() }, w.source)).rejects.toThrow(
    'data_archive_unavailable'
  );
  const digest = 'sha256:' + 'b'.repeat(64);
  await expect(w.owner.read(w.inv, { ...w.source, digest, revision: digest })).rejects.toThrow(
    'data_archive_unavailable'
  );
  const controller = new AbortController();
  controller.abort(new Error('archive canceled'));
  await expect(w.owner.read({ ...w.inv, signal: controller.signal }, w.source)).rejects.toThrow(
    'archive canceled'
  );
});

it('rejects authorization and actor changes after reading real artifact bytes', async () => {
  const w = await world();
  let checks = 0;
  const owner = localDataArchives({
    subjectId: w.inv.subjectId,
    artifacts: w.artifacts,
    actor: async () => {
      if (++checks > 1) throw new Error('revoked after read');
      return w.actor;
    }
  });
  await expect(owner.read(w.inv, w.source)).rejects.toThrow('revoked after read');
  checks = 0;
  const changed = localDataArchives({
    subjectId: w.inv.subjectId,
    artifacts: w.artifacts,
    actor: async () => (++checks > 1 ? { ...w.actor, tenantId: newEntityId() } : w.actor)
  });
  await expect(changed.read(w.inv, w.source)).rejects.toThrow('data_archive_unavailable');
});

it('restores an empty real archive into a frozen build while retaining its source for later revocation', async () => {
  const w = await world();
  const consumed = new DataSourceConsumption(w.owner);
  const store = await openUnifiedDataStore(
    w.db,
    consumed.resources,
    {},
    {
      authorize: async () => {
        w.inv.signal.throwIfAborted();
      }
    }
  );
  const publications = await openDataPublications(w.db, store, {
    put: async () => {
      throw new Error('unexpected export');
    },
    read: (id, digest) => consumed.resources.read(w.inv, dataArchiveSource(id, digest))
  });
  const artifactId = w.source.resource.kind === 'keeco' ? w.source.resource.entityId : '';
  const result = await publications.call(w.inv, 'data.workspace.restore', {
    artifactId,
    digest: w.source.digest
  });
  expect(result).toMatchObject({ state: 'frozen', generationIds: [] });
  expect(consumed.snapshot().map((item) => item.source)).toEqual([w.source]);
  expect((await w.db.query('SELECT state FROM data_publication_builds')).rows).toEqual([
    { state: 'frozen' }
  ]);
  await w.artifacts.remove(w.actor.tenantId, artifactId);
  await expect(consumed.validate()).rejects.toThrow();
});
