import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { textDigest } from '@keeco/plugins/data';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  openSqliteDataRepository,
  openDataSemanticIndex,
  openDataSettingsStore
} from './helpers/local-stores.js';

it('preserves generation parts, vectors and settings across owner migration and reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-owner-'));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const old = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000
    });
    const login = await old.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    await db.migrate('unified-data', 1, [
      {
        sql: 'CREATE TABLE data_generations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,source_key TEXT NOT NULL,representation TEXT NOT NULL)'
      },
      {
        sql: 'CREATE TABLE data_heads(account_id TEXT NOT NULL,source_key TEXT NOT NULL,generation_id TEXT NOT NULL,PRIMARY KEY(account_id,source_key))'
      }
    ]);
    const value = {
      id: newEntityId(),
      kind: 'document' as const,
      text: '原始资料😀',
      rows: [],
      columns: [],
      vector: [0.25, 0.75],
      source: {
        resource: { kind: 'keeco' as const, owner: 'artifact', entityId: newEntityId() },
        revision: '1',
        digest: textDigest('原始资料😀'),
        readMode: 'immutable' as const
      }
    };
    const key = JSON.stringify(value.source.resource);
    await db.query('INSERT INTO data_generations VALUES(?,?,?,?)', [
      value.id,
      accountId,
      key,
      JSON.stringify(value)
    ]);
    await db.query('INSERT INTO data_heads VALUES(?,?,?)', [accountId, key, value.id]);
    await db.migrate('data-chunk-index', 1, [
      {
        sql: 'CREATE TABLE data_chunk_vectors(account_id TEXT NOT NULL,generation_id TEXT NOT NULL REFERENCES data_generations(id) ON DELETE CASCADE,profile TEXT NOT NULL,chunk_offset INTEGER NOT NULL,digest TEXT NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(account_id,generation_id,profile,chunk_offset))'
      },
      { sql: 'CREATE INDEX data_chunk_reuse ON data_chunk_vectors(account_id,profile,digest)' }
    ]);
    await db.query('INSERT INTO data_chunk_vectors VALUES(?,?,?,?,?,?)', [
      accountId,
      value.id,
      'profile',
      0,
      value.source.digest,
      '[0.25,0.75]'
    ]);
    await db.migrate('data-settings', 1, [
      {
        sql: 'CREATE TABLE data_settings(account_id TEXT PRIMARY KEY,embedding_model_id TEXT,revision INTEGER NOT NULL)'
      }
    ]);
    const modelId = newEntityId();
    await db.query('INSERT INTO data_settings VALUES(?,?,7)', [accountId, modelId]);
    const owner = await ensureTestLocalOwner(db);
    let repository = await openSqliteDataRepository(db);
    await openDataSemanticIndex(db);
    expect(await repository.readGeneration(owner.ownerId, value.id)).toEqual(value);
    expect(await repository.readGeneration(accountId, value.id)).toBeUndefined();
    expect((await db.query('SELECT owner_id,vector FROM data_chunk_vectors')).rows).toEqual([
      { owner_id: owner.ownerId, vector: '[0.25,0.75]' }
    ]);
    expect(await (await openDataSettingsStore(db)).read(owner.ownerId)).toEqual({
      embeddingModelId: modelId,
      revision: 7
    });
    await db.close();
    db = await SqliteDatabase.open(path);
    repository = await openSqliteDataRepository(db);
    await openDataSemanticIndex(db);
    expect(await repository.readGeneration(owner.ownerId, value.id)).toEqual(value);
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
