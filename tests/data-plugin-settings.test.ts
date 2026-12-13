import { ensureTestLocalOwner } from './helpers/local-owner.js';
// Actual persistence and deterministic vector arithmetic; no model substitute.
import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { dataCosine, type DataInvocation } from '../packages/plugins/src/modules/data/index.js';
import {
  openUnifiedDataStore,
  openDataSemanticIndex,
  openDataSettingsStore
} from './helpers/local-stores.js';

it('persists account defaults, detects lost updates and preserves previously captured settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-settings-'));
  let db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    await ensureTestLocalOwner(db);
    let store = await openDataSettingsStore(db);
    const subjectId = newEntityId(),
      modelId = newEntityId();
    expect(await store.read(subjectId)).toEqual({ embeddingModelId: null, revision: 0 });
    const bound = await store.save(subjectId, { embeddingModelId: modelId, revision: 0 });
    await expect(store.save(subjectId, { embeddingModelId: null, revision: 0 })).rejects.toThrow(
      'data_settings_conflict'
    );
    expect(await store.read(newEntityId())).toEqual({ embeddingModelId: null, revision: 0 });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    store = await openDataSettingsStore(db);
    expect(await store.read(subjectId)).toEqual(bound);
    expect(await store.save(subjectId, { embeddingModelId: null, revision: 1 })).toEqual({
      embeddingModelId: null,
      revision: 2
    });
    expect(bound).toEqual({ embeddingModelId: modelId, revision: 1 });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('refuses semantic operations without a configured embedding model; no lexical masquerade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-semantic-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    await ensureTestLocalOwner(db);
    const inv: DataInvocation = {
      subjectId: newEntityId(),
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: 'sha256:' + 'a'.repeat(64),
      signal: new AbortController().signal
    };
    const data = await openUnifiedDataStore(
      db,
      {
        read: async () => {
          throw new Error('no_source');
        }
      },
      {},
      { authorize: async () => {} }
    );
    const semantic = await openDataSemanticIndex(db);
    await expect(
      semantic.call(data, {}, inv, 'data.search.semantic', {
        query: '验收',
        generationIds: [newEntityId()]
      })
    ).rejects.toThrow('data_embedding_not_configured');
    expect((await db.query('SELECT * FROM data_chunk_vectors')).rows).toHaveLength(0);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('compares compatible vectors and rejects nonfinite, zero and mismatched vectors', () => {
  expect(dataCosine([1, 0], [0, 1])).toBe(0);
  expect(dataCosine([1e200, 1e200], [1e200, 1e200])).toBeCloseTo(1);
  for (const vector of [[], [0, 0], [NaN, 1], [Infinity, 1], [1]])
    expect(() => dataCosine(vector, [1, 0])).toThrow('data_vector_incompatible');
});
