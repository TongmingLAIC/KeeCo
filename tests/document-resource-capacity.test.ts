import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { FsObjectStore, SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import {
  DocumentContentStore,
  SqliteDocumentStore,
  SqlDocumentStore,
  documentDigest,
  type DocumentStore
} from '@keeco/document';

async function roundTrip(store: DocumentStore) {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const id = newEntityId();
  const content = Buffer.alloc(21 * 1024 * 1024, 'a');
  for (let version = 1; version <= 2; version++) {
    content[0] = version;
    const digest = documentDigest(content);
    await store.commitBatch(actor, id, {
      expectedVersion: version - 1,
      revision: { id, version, content, digest, format: 'text', sourceName: 'large.txt' },
      proposals: [],
      receipt: { key: `save-${version}`, digest, response: { version } }
    });
    const saved = await store.readDocument(actor, id, version);
    expect(saved.content.length).toBe(content.length);
    expect(Buffer.from(saved.content).equals(content)).toBe(true);
  }
  expect((await store.readDocument(actor, id, 1)).content[0]).toBe(1);
  expect((await store.readDocument(actor, id, 2)).content[0]).toBe(2);
  return id;
}

test('SQLite saves and reopens two revisions over 20 MiB as file references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-resource-sqlite-'));
  const db = await SqliteDatabase.open(join(root, 'index.sqlite'));
  try {
    const store = new SqliteDocumentStore(
      db,
      new DocumentContentStore(new FsObjectStore(join(root, 'objects')))
    );
    await store.initialize();
    const id = await roundTrip(store);
    const rows = (
      await db.query(
        'SELECT content,content_ref,content_bytes FROM document_revisions WHERE document_id=?',
        [id]
      )
    ).rows;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.content).toBeNull();
      expect(String(row.content_ref).length).toBeLessThan(512);
      expect(row.content_bytes).toBeGreaterThan(20 * 1024 * 1024);
    }
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test('PostgreSQL saves and reads large revisions without file bytes in the database', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Isolated PostgreSQL configuration is required');
  const schema = `office_resource_${newEntityId().replaceAll('-', '')}`;
  const root = await mkdtemp(join(tmpdir(), 'keeco-resource-pg-'));
  const pool = createPool({ ...config.database, schema }, () => {});
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    for (const migration of [
      '0026_document_authority.sql',
      '0257_document_identity_bindings.sql',
      '0274_sync_authority.sql',
      '0320_resource_handoff_owners.sql',
      '0337_document_content_references.sql',
      '0338_document_reference_capacity.sql',
      '0890_document_content_bytes.sql'
    ])
      await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
    const id = await roundTrip(
      new SqlDocumentStore(postgresEngine(pool), new DocumentContentStore(new FsObjectStore(root)))
    );
    const rows = (
      await pool.query('SELECT content,content_ref FROM document_revisions WHERE document_id=$1', [
        id
      ])
    ).rows;
    expect(rows).toHaveLength(2);
    expect(
      rows.every((row) => row.content === null && row.content_ref.bytes === 21 * 1024 * 1024)
    ).toBe(true);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
