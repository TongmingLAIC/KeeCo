import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, FsObjectStore, postgresEngine } from '@keeco/storage';
import { DocumentContentStore, SqlDocumentStore, documentDigest } from '@keeco/document';
import { SqlDocumentRevisionSource } from '@keeco/execution-plane';
import { numberedParameters } from './helpers/pg-sql.js';

it('stores PG document files outside SQL, migrates legacy bytea recoverably and preserves proposal/handoff bytes', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `document_objects_${randomBytes(8).toString('hex')}`;
  const root = await mkdtemp(join(tmpdir(), 'keeco-pg-document-objects-'));
  const pool = createPool({ ...config.database, schema }, () => {});
  const objects = new FsObjectStore(root);
  const files = new DocumentContentStore(objects);
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const id = newEntityId(),
    proposalId = newEntityId();
  const bytes = Buffer.alloc(3 * 1024 * 1024, 42);
  const digest = documentDigest(bytes);
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    for (const name of [
      '0026_document_authority.sql',
      '0257_document_identity_bindings.sql',
      '0274_sync_authority.sql',
      '0320_resource_handoff_owners.sql',
      '0337_document_content_references.sql',
      '0338_document_reference_capacity.sql',
      '0890_document_content_bytes.sql'
    ])
      await pool.query(await readFile(`migrations/${name}`, 'utf8'));
    const store = new SqlDocumentStore(postgresEngine(pool), files);
    await store.commitBatch(actor, id, {
      expectedVersion: 0,
      revision: { id, version: 1, content: bytes, digest, format: 'text', sourceName: 'large.txt' },
      proposals: [],
      receipt: { key: 'first', digest, response: {} }
    });
    const row = (
      await pool.query('SELECT content,content_ref FROM document_revisions WHERE document_id=$1', [
        id
      ])
    ).rows[0];
    expect(row.content).toBeNull();
    expect(row.content_ref.bytes).toBe(bytes.length);
    expect(JSON.stringify(row).length).toBeLessThan(512);
    expect(
      (
        await new SqlDocumentStore(
          postgresEngine(pool),
          new DocumentContentStore(new FsObjectStore(root))
        ).readDocument(actor, id, 1)
      ).content
    ).toEqual(bytes);
    const source = new SqlDocumentRevisionSource(postgresEngine(pool, { detached: true }), files);
    const query = {
      tenantId: actor.tenantId,
      ownerUserId: actor.userId,
      documentId: id,
      version: 1
    };
    expect(await source.describe(query)).toMatchObject({ contentLength: bytes.length, digest });
    expect(await source.read(query)).toEqual(bytes);

    const proposal = {
      id: proposalId,
      baseVersion: 1,
      digest,
      content: bytes,
      metadata: { review: true, label: 'draft' },
      status: 'pending' as const
    };
    await store.commitBatch(actor, id, {
      expectedVersion: 1,
      revision: null,
      proposals: [proposal],
      receipt: { key: 'propose', digest, response: {} }
    });
    expect((await pool.query('SELECT content FROM document_proposals')).rows[0].content).toBeNull();
    await store.commitBatch(actor, id, {
      expectedVersion: 1,
      revision: null,
      proposals: [{ ...proposal, metadata: { label: 'draft', review: true }, status: 'rejected' }],
      receipt: { key: 'reject', digest, response: {} }
    });
    expect((await store.readProposal(actor, id, proposalId)).content).toEqual(bytes);

    // A pre-upgrade row stays intact when object writing fails; retry migrates it atomically.
    const legacyId = newEntityId();
    await pool.query(
      'INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES($1,$2,$3,1,$4,$5,$6,$7)',
      [actor.tenantId, actor.userId, legacyId, bytes, digest, 'text', 'legacy.txt']
    );
    const failing = vi
      .spyOn(objects, 'put')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(store.migrateInlineContent(actor, legacyId)).rejects.toThrow(
      'storage unavailable'
    );
    failing.mockRestore();
    expect(
      (await pool.query('SELECT content FROM document_revisions WHERE document_id=$1', [legacyId]))
        .rows[0].content
    ).toEqual(bytes);
    await store.migrateInlineContent(actor, legacyId);
    expect(
      (
        await pool.query(
          'SELECT content,content_ref FROM document_revisions WHERE document_id=$1',
          [legacyId]
        )
      ).rows[0]
    ).toMatchObject({ content: null, content_ref: { digest } });
    expect((await store.readDocument(actor, legacyId, 1)).content).toEqual(bytes);

    const snapshot = await store.authorityHandoff.snapshot(actor, id);
    const target = { ...actor, userId: newEntityId() };
    const transferId = newEntityId();
    const transferDigest = await store.authorityHandoff.stage(target, id, transferId, snapshot);
    const staged = (await pool.query('SELECT snapshot FROM document_handoff_staging')).rows[0]
      .snapshot;
    expect(staged.length).toBeLessThan(512);
    const statements = await store.authorityHandoff.activation(
      target,
      id,
      transferId,
      transferDigest
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const statement of statements)
        await client.query(numberedParameters(statement.sql), statement.params as unknown[]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    expect((await store.readDocument(target, id, 1)).content).toEqual(bytes);
    expect((await store.readProposal(target, id, proposalId)).status).toBe('rejected');
  } finally {
    vi.restoreAllMocks();
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
