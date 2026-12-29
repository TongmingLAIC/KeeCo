import { testDocumentContent } from './helpers/document-content.js';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { SqlHandoffStore } from '@keeco/session';
import { LocalDocumentHandoff } from '../apps/api/src/local-document-handoff.js';

it('commits PostgreSQL original-ID document authority with the original history and receipts, fences writers and recovers failed activation', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const database = config.database;
  const pools: ReturnType<typeof createPool>[] = [];
  const schemas: string[] = [];
  const admin = createPool({ ...database, maxConnections: 2 }, () => {});
  try {
    const boot = async () => {
      const schema = `peer_document_${randomBytes(8).toString('hex')}`;
      await admin.query(`CREATE SCHEMA "${schema}"`);
      schemas.push(schema);
      const pool = createPool({ ...database, schema, maxConnections: 3 }, () => {});
      pools.push(pool);
      for (const migration of [
        '0026_document_authority.sql',
        '0257_document_identity_bindings.sql',
        '0274_sync_authority.sql',
        '0320_resource_handoff_owners.sql',
        '0337_document_content_references.sql',
        '0810_sync_handoff_owner_column.sql',
        '0890_document_content_bytes.sql',
        '1102_sync_handoff_owner_contract.sql'
      ])
        await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
      const owner = {
        tenantId: newEntityId(),
        userId: newEntityId(),
        accountId: newEntityId(),
        pairingId: newEntityId(),
        grantId: newEntityId()
      };
      const nodeId = newEntityId();
      const documents = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
      const store = new SqlHandoffStore(postgresEngine(pool), { owner: 'account' });
      const governance = {
        verify: async ({ tenantId }: { tenantId: string }) => ({
          allowed: tenantId === owner.tenantId,
          policyRevision: 1
        })
      };
      const service = new LocalDocumentHandoff({
        store,
        documents,
        governance,
        nodeId: () => nodeId
      });
      return { pool, owner, nodeId, documents, store, service, governance };
    };
    const a = await boot(),
      b = await boot();
    const id = newEntityId(),
      proposalId = newEntityId();
    const content = Buffer.from('original history');
    const revision = (version: number) => ({
      id,
      version,
      content,
      digest: documentDigest(content),
      format: 'text' as const,
      sourceName: 'history.txt'
    });
    const write = (host: typeof a, key: string, version: number) =>
      host.documents.commitBatch(host.owner, id, {
        expectedVersion: version - 1,
        revision: revision(version),
        proposals: [],
        receipt: { key, digest: documentDigest(content), response: { version } }
      });
    await write(a, 'create', 1);
    await a.documents.commitBatch(a.owner, id, {
      expectedVersion: 1,
      revision: revision(2),
      proposals: [
        {
          id: proposalId,
          baseVersion: 1,
          content,
          digest: documentDigest(content),
          metadata: { source: 'review' },
          status: 'pending'
        }
      ],
      receipt: { key: 'edit', digest: documentDigest(content), response: { version: 2 } }
    });
    const prepared = await a.service.prepare(a.owner, id, b.nodeId);
    await expect(write(a, 'frozen', 3)).rejects.toThrow('资源授权已冻结或封存。');
    await b.service.stage(b.owner, prepared.record, prepared.snapshot);
    await expect(b.documents.readDocument(b.owner, id, 0)).rejects.toThrow(
      '此处的资源授权未生效。'
    );
    await expect(
      b.store.bindLocalOwner({
        ...b.owner,
        accountId: newEntityId(),
        transferId: prepared.record.transferId,
        role: 'target'
      })
    ).rejects.toThrow('owner_conflict');
    const sealed = await a.service.seal(prepared.record.transferId);
    await b.pool
      .query(`CREATE FUNCTION isolated_activation_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated activation failure'; END $$;
      CREATE TRIGGER isolated_activation_failure BEFORE INSERT ON document_receipts FOR EACH ROW EXECUTE FUNCTION isolated_activation_failure()`);
    await expect(b.service.activate(b.owner, sealed.record, sealed.proof)).rejects.toThrow(
      'isolated activation failure'
    );
    expect((await b.store.read(sealed.record.transferId))?.phase).toBe('source-sealed');
    expect((await b.pool.query('SELECT * FROM document_revisions')).rowCount).toBe(0);
    expect((await b.pool.query('SELECT * FROM document_handoff_staging')).rowCount).toBe(1);
    expect(
      (
        await b.pool.query('SELECT * FROM sync_authorizations WHERE tenant_id=$1', [
          b.owner.tenantId
        ])
      ).rowCount
    ).toBe(0);
    await b.pool.query('DROP TRIGGER isolated_activation_failure ON document_receipts');
    await b.service.activate(b.owner, sealed.record, sealed.proof);
    await b.service.activate(b.owner, sealed.record, sealed.proof);
    expect(
      (
        await b.pool.query('SELECT generation FROM sync_authorizations WHERE tenant_id=$1', [
          b.owner.tenantId
        ])
      ).rows[0].generation
    ).toBe('1');
    await a.service.complete(sealed.record.transferId, sealed.proof);
    await b.service.complete(sealed.record.transferId, sealed.proof);
    expect((await b.documents.readDocument(b.owner, id, 1)).content).toEqual(content);
    expect((await b.documents.readDocument(b.owner, id, 0)).version).toBe(2);
    expect((await b.documents.readProposal(b.owner, id, proposalId)).status).toBe('pending');
    expect((await b.documents.readReceipt(b.owner, id, 'edit')).response).toEqual({ version: 2 });
    await expect(b.documents.readDocument(a.owner, id, 0)).rejects.toThrow(
      'document：未找到文档。'
    );
    expect(
      (
        await b.documents.commitBatch(b.owner, id, {
          expectedVersion: 0,
          revision: null,
          proposals: [],
          receipt: { key: 'edit', digest: documentDigest(content), response: {} }
        })
      ).replayed
    ).toBe(true);
    await write(b, 'target', 3);
    const restored = new SqlDocumentStore(postgresEngine(a.pool), testDocumentContent(a.pool));
    new LocalDocumentHandoff({
      store: new SqlHandoffStore(postgresEngine(a.pool), { owner: 'account' }),
      documents: restored,
      governance: a.governance,
      nodeId: () => a.nodeId
    });
    await expect(
      restored.commitBatch(a.owner, id, {
        expectedVersion: 2,
        revision: revision(3),
        proposals: [],
        receipt: { key: 'restart', digest: documentDigest(content), response: {} }
      })
    ).rejects.toThrow('资源授权已冻结或封存。');
    expect((await b.pool.query('SELECT * FROM document_handoff_staging')).rowCount).toBe(0);
    expect(a.owner.accountId).not.toBe(b.owner.accountId);
  } finally {
    for (const pool of pools) await pool.end();
    for (const schema of schemas) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
}, 30000);
