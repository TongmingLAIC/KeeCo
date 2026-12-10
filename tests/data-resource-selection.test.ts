// Real isolated SQLite and filesystem originals; no model is configured.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { textDigest, type DataInvocation, type VersionRef } from '@keeco/plugins/data';
import { openSqliteDataRepository } from '../packages/plugins/src/modules/data/repository-sqlite.js';
import { UnifiedDataStore } from '../packages/plugins/src/modules/data/store.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('selects the requested original before entering source visibility authorities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-resource-selection-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const inv: DataInvocation = {
      subjectId: owner.ownerId,
      sessionId: newEntityId(),
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: `sha256:${'a'.repeat(64)}`,
      signal: new AbortController().signal
    };
    const allowed = new Set<string>();
    const file = async (text: string): Promise<VersionRef> => {
      const id = newEntityId();
      await writeFile(join(root, id), text);
      allowed.add(id);
      return {
        resource: { kind: 'keeco', owner: 'file', entityId: id },
        revision: '1',
        digest: textDigest(text),
        readMode: 'immutable'
      };
    };
    const selected = await file('selected source'),
      unrelated = await file('unrelated source');
    if (selected.resource.kind !== 'keeco') throw new Error('local source required');
    const selectedId = selected.resource.entityId;
    let restrictVisibility = false;
    const seen: string[] = [];
    const repository = await openSqliteDataRepository(db);
    const catalog = repository.catalog.bind(repository);
    let reorderRows = false;
    repository.catalog = async (...args) =>
      (await catalog(...args)).map((row) => {
        const resource = row.source.resource;
        return reorderRows && resource.kind === 'keeco'
          ? {
              ...row,
              source: {
                ...row.source,
                resource: {
                  entityId: resource.entityId,
                  owner: resource.owner,
                  kind: resource.kind
                }
              }
            }
          : row;
      });
    const store = new UnifiedDataStore(
      repository,
      {
        read: async (who, source) => {
          who.signal.throwIfAborted();
          if (
            who.subjectId !== owner.ownerId ||
            source.resource.kind !== 'keeco' ||
            !allowed.has(source.resource.entityId)
          )
            throw new Error('source_denied');
          const text = await readFile(join(root, source.resource.entityId), 'utf8');
          if (textDigest(text) !== source.digest) throw new Error('source_changed');
          return text;
        },
        visible: async (who, source) => {
          if (source.resource.kind !== 'keeco') return false;
          seen.push(source.resource.entityId);
          if (restrictVisibility && source.resource.entityId !== selectedId)
            throw new Error('unrelated_source_checked');
          return who.subjectId === owner.ownerId && allowed.has(source.resource.entityId);
        }
      },
      {},
      {
        authorize: async (who) => {
          who.signal.throwIfAborted();
          if (who.subjectId !== owner.ownerId) throw new Error('operation_denied');
        }
      }
    );
    const stored = await store.store(inv, selected, 'document', null, 'selected.txt');
    await store.store(inv, unrelated, 'document', null, 'unrelated.txt');
    restrictVisibility = true;
    const readGeneration = repository.readGeneration.bind(repository);
    repository.readGeneration = async () => {
      throw new Error('lookup_loaded_representation_body');
    };
    const metadataSession = { ...inv, sessionId: newEntityId() };
    expect(await store.originalForResource(metadataSession, selected)).toEqual({
      id: stored.generationId,
      name: 'selected.txt',
      kind: 'document',
      source: selected
    });
    expect((await store.catalog(metadataSession)).map((row) => row.id)).toEqual([
      stored.generationId
    ]);
    await expect(store.forResource(metadataSession, selected)).rejects.toThrow(
      'lookup_loaded_representation_body'
    );
    repository.readGeneration = readGeneration;
    const unindexed = await file('not yet ingested');
    const controller = new AbortController();
    const headers = repository.headers.bind(repository);
    repository.headers = async (...args) => {
      const rows = await headers(...args);
      controller.abort();
      return rows;
    };
    await expect(
      store.originalForResource({ ...inv, signal: controller.signal }, unindexed)
    ).rejects.toMatchObject({ name: 'AbortError' });
    repository.headers = headers;
    seen.length = 0;
    expect((await store.catalogForResources(inv, [selected])).map((row) => row.id)).toEqual([
      stored.generationId
    ]);
    seen.length = 0;
    expect(await store.catalogForResources(inv, [])).toEqual([]);
    expect(seen).toEqual([]);
    await expect(
      store.catalogForResources({ ...inv, subjectId: newEntityId() }, [])
    ).rejects.toThrow('operation_denied');
    const rows = await store.forResource(inv, selected);
    expect(rows.map((row) => row.id)).toEqual([stored.generationId]);
    expect(rows[0]!.text).toBe('selected source');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((id) => id === selectedId)).toBe(true);
    // Change decoded key order without corrupting persisted source/session keys.
    reorderRows = true;
    expect((await store.forResource(inv, selected)).map((row) => row.id)).toEqual([
      stored.generationId
    ]);
    const reordered = {
      ...selected,
      resource: { entityId: selectedId, owner: 'file', kind: 'keeco' as const }
    };
    expect(
      (await store.catalogForResources(inv, [reordered, selected])).map((row) => row.id)
    ).toEqual([stored.generationId]);
    expect(
      await store.catalogForResources(inv, [
        { ...selected, resource: { ...reordered.resource, owner: 'another-owner' } }
      ])
    ).toEqual([]);
    const otherSession = { ...inv, sessionId: newEntityId() };
    expect(await store.catalogForResources(otherSession, [selected])).toEqual([]);
    expect(await store.catalog(otherSession)).toEqual([]);
    await store.forResource(otherSession, selected);
    restrictVisibility = false;
    expect((await store.catalog(otherSession)).map((row) => row.id)).toEqual([stored.generationId]);
    await expect(store.forResource({ ...inv, subjectId: newEntityId() }, selected)).rejects.toThrow(
      'operation_denied'
    );
    allowed.delete(selectedId);
    expect(await store.catalogForResources(inv, [selected])).toEqual([]);
    const deniedSession = { ...inv, sessionId: newEntityId() };
    await expect(store.originalForResource(deniedSession, selected)).rejects.toThrow(
      'source_denied'
    );
    await expect(
      store.originalForResource({ ...inv, subjectId: newEntityId() }, selected)
    ).rejects.toThrow('operation_denied');
    await expect(store.forResource(deniedSession, selected)).rejects.toThrow('source_denied');
    expect(await store.catalog(deniedSession)).toEqual([]);
    allowed.add(selectedId);
    await writeFile(join(root, selectedId), 'changed original');
    await expect(store.originalForResource(inv, selected)).rejects.toThrow('source_changed');
    await expect(store.forResource(inv, selected)).rejects.toThrow('source_changed');
  } finally {
    try {
      await db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 30000);

it('selects all document and structured-table metadata for exactly the requested original', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-resource-selection-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const inv: DataInvocation = {
      subjectId: owner.ownerId,
      sessionId: newEntityId(),
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: textDigest('installed app'),
      signal: new AbortController().signal
    };
    const filename = join(root, 'structured.json');
    const text = '[{"name":"first","count":1},{"name":"second","count":2}]';
    await writeFile(filename, text);
    const source: VersionRef = {
      resource: { kind: 'keeco', owner: 'file', entityId: newEntityId() },
      revision: '1',
      digest: textDigest(text),
      readMode: 'conditional'
    };
    const store = await UnifiedDataStore.open(
      db,
      { read: async () => readFile(filename, 'utf8') },
      {},
      { authorize: async () => {} }
    );
    const saved = await store.storeStructured(inv, source, 'structured.json', null);
    expect(await store.originalForResource(inv, source)).toEqual({
      id: saved.generationId,
      name: 'structured.json',
      kind: 'document',
      source
    });
    const rows = await store.catalogForResources(inv, [source]);
    expect(rows.map((row) => row.id).sort()).toEqual(
      [saved.generationId, ...saved.tables.map((table) => table.generationId)].sort()
    );
    expect(rows.map((row) => row.kind).sort()).toEqual(['document', 'table']);
    expect(await store.catalogForResources({ ...inv, sessionId: newEntityId() }, [source])).toEqual(
      []
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
